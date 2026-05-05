/**
 * Health probe that exercises mediasoup workers AND the Redis coordination
 * client, not just the event loop.
 *
 * Why: a wedged event loop or hung worker can leave Express responsive while
 * real SFU work is failing (the zombie-ffmpeg incident proved this). The
 * coordinator's failure detector — and the distributed-core failure detector
 * coming in phase 1 — both inherit /api/health as their liveness signal, so
 * we have to actually round-trip through each worker here. Same logic for
 * Redis: a hung Redis client masquerades as alive until something actually
 * tries to use it.
 *
 * Strategy:
 *   - For each worker in deps, call worker.getResourceUsage() (returns a
 *     Promise; cheap; round-trips to the worker subprocess).
 *   - Then call worker.getDump() (deeper probe that exercises the worker's
 *     main message-loop, not just a rusage fetch). A wedged worker can
 *     still answer getResourceUsage from its dispatch thread while
 *     deadlocked on getDump — covering both is the gap §6 audit ask.
 *   - Issue redisMesh.client.ping() with the same 1s timeout if a
 *     RedisMeshState instance is wired into deps.
 *   - Any reject, timeout, or closed worker → 503 unhealthy.
 *   - Cache the verdict for 2 seconds keyed on (Date.now() / 2000 | 0) so
 *     a burst of probes doesn't hammer the workers or Redis.
 *   - Fail closed: any unexpected exception → 503, never 200 or 500.
 */

const PROBE_TIMEOUT_MS = 1000;
const CACHE_BUCKET_MS = 2000;

/** Collect mediasoup workers from the dependencies bag. Multiple shapes
 *  exist in this codebase (single `worker` plus `routerManager.workers[]`),
 *  so we look in both and dedupe by pid. */
function collectWorkers(deps) {
  const seen = new Map();
  const add = (w) => {
    if (!w || typeof w !== 'object') return;
    const key = w.pid != null ? w.pid : w;
    if (!seen.has(key)) seen.set(key, w);
  };

  if (deps) {
    if (Array.isArray(deps.workers)) deps.workers.forEach(add);
    if (deps.worker) add(deps.worker);
    if (deps.routerManager && Array.isArray(deps.routerManager.workers)) {
      deps.routerManager.workers.forEach(add);
    }
  }
  return Array.from(seen.values());
}

/** Run fn() with a hard timeout. Resolves to {ok, value, error}. */
function withTimeout(promise, ms, label) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: new Error(`${label} timed out after ${ms}ms`) });
    }, ms);

    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: error instanceof Error ? error : new Error(String(error)) });
      }
    );
  });
}

/**
 * Probe Redis. Resolves to {ok, reason?}. If no Redis is wired up, returns
 * {ok: true, skipped: true} — many local dev setups run without Redis.
 */
async function probeRedis(deps) {
  const rms = deps && deps.redisMesh;
  if (!rms || !rms.client) return { ok: true, skipped: true };
  if (rms.connected === false) {
    return { ok: false, reason: 'redisMesh.connected === false' };
  }
  let p;
  try {
    p = rms.client.ping();
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
  const result = await withTimeout(p, PROBE_TIMEOUT_MS, 'redis.ping');
  if (!result.ok) {
    return { ok: false, reason: result.error && result.error.message ? result.error.message : String(result.error) };
  }
  return { ok: true };
}

/**
 * Probe every worker + Redis once. Resolves to:
 *   { healthy: true,  workers: N, redis: 'ok'|'skipped' }
 *   { healthy: false, failedWorker: <pid|index>, reason: <message> }
 *   { healthy: false, failedDep: 'redis', reason: <message> }
 */
async function probeWorkers(deps) {
  const workers = collectWorkers(deps);
  if (workers.length === 0) {
    // No workers wired up at all → unhealthy. We never want to claim "ok"
    // on a process that has nothing to serve.
    return { healthy: false, failedWorker: null, reason: 'no mediasoup workers registered' };
  }

  for (let i = 0; i < workers.length; i++) {
    const w = workers[i];
    const ident = w && w.pid != null ? w.pid : i;

    if (w && w.closed) {
      return { healthy: false, failedWorker: ident, reason: 'worker closed' };
    }

    let probe;
    try {
      probe = typeof w.getResourceUsage === 'function'
        ? w.getResourceUsage()
        : Promise.resolve({ probe: 'no-op' });
    } catch (err) {
      return {
        healthy: false,
        failedWorker: ident,
        reason: err && err.message ? err.message : String(err),
      };
    }

    const result = await withTimeout(probe, PROBE_TIMEOUT_MS, `worker[${ident}].getResourceUsage`);
    if (!result.ok) {
      return {
        healthy: false,
        failedWorker: ident,
        reason: result.error && result.error.message ? result.error.message : String(result.error),
      };
    }

    // Second-layer probe: getDump round-trips through the worker's main
    // message-loop. A wedged worker can still answer getResourceUsage from
    // its dispatch thread while deadlocked on getDump. Skip silently if
    // the worker doesn't expose getDump (test doubles, future API drift).
    if (typeof w.getDump === 'function') {
      let dumpProbe;
      try {
        dumpProbe = w.getDump();
      } catch (err) {
        return {
          healthy: false,
          failedWorker: ident,
          reason: err && err.message ? err.message : String(err),
        };
      }
      const dumpResult = await withTimeout(dumpProbe, PROBE_TIMEOUT_MS, `worker[${ident}].getDump`);
      if (!dumpResult.ok) {
        return {
          healthy: false,
          failedWorker: ident,
          reason: dumpResult.error && dumpResult.error.message ? dumpResult.error.message : String(dumpResult.error),
        };
      }
    }
  }

  const redis = await probeRedis(deps);
  if (!redis.ok) {
    return { healthy: false, failedDep: 'redis', reason: redis.reason };
  }

  return {
    healthy: true,
    workers: workers.length,
    redis: redis.skipped ? 'skipped' : 'ok',
  };
}

/**
 * Build the express handler. Uses a tiny in-memory cache keyed on a 2-second
 * bucket so probe bursts (e.g. kubelet + coordinator both polling) don't
 * each round-trip every worker.
 *
 * Readiness logic: if current connections >= 80% of MAX_CONNECTIONS, the
 * readinessProbe (if configured) will see this as unready. Liveness always
 * passes if workers are healthy.
 */
function createHealthHandler(dependencies) {
  let cacheBucket = -1;
  let cachedProbe = null;

  async function getProbe() {
    const bucket = (Date.now() / CACHE_BUCKET_MS) | 0;
    if (bucket === cacheBucket && cachedProbe) return cachedProbe;
    // Run, then cache. We cache the resolved value — failure or success —
    // for the bucket; the next bucket re-probes.
    const probe = probeWorkers(dependencies).catch((err) => ({
      healthy: false,
      failedWorker: null,
      reason: err && err.message ? err.message : String(err),
    }));
    cachedProbe = probe;
    cacheBucket = bucket;
    return probe;
  }

  return async function healthHandler(req, res) {
    const nodeId = req.nodeId || process.env.NODE_ID || 'unknown';

    let probe;
    try {
      probe = await getProbe();
    } catch (err) {
      // Belt-and-suspenders: getProbe already converts rejects into a
      // failure verdict, but never let an exception escape as 200/500.
      return res.status(503).json({
        nodeId,
        status: 'unhealthy',
        failedWorker: null,
        reason: err && err.message ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }

    if (!probe.healthy) {
      return res.status(503).json({
        nodeId,
        status: 'unhealthy',
        failedWorker: probe.failedWorker !== undefined ? probe.failedWorker : null,
        failedDep: probe.failedDep || null,
        reason: probe.reason,
        timestamp: new Date().toISOString(),
      });
    }

    // Happy path — preserve the legacy {status: 'ok'/'healthy', ...} shape
    // that existing clients (WebServer.performHealthChecks, kubelet probe,
    // coordinator) expect.
    try {
      const cpuUsage = process.cpuUsage();
      const memUsage = process.memoryUsage();
      const cpuPercent = Math.min(100, (cpuUsage.user + cpuUsage.system) / 10000);
      const memPercent = (memUsage.heapUsed / memUsage.heapTotal) * 100;

      const connections = dependencies.peerManager
        ? dependencies.peerManager.getActivePeerCount()
        : 0;

      const routerInfo = dependencies.router
        ? { id: dependencies.router.id, closed: dependencies.router.closed }
        : null;

      const transportCounts = dependencies.transportManager
        ? {
            producers: dependencies.transportManager.getProducerCount(),
            consumers: dependencies.transportManager.getConsumerCount(),
            transports: dependencies.transportManager.getTransportCount(),
          }
        : {};

      // Readiness signal: if connections >= 80% of MAX_CONNECTIONS, mark as
      // unready so kubelet stops routing new traffic to this pod.
      const flags = require('../config/flags');
      const connectionCapacity = transportCounts.transports || 0;
      const maxConnections = flags.MAX_CONNECTIONS;
      const readinessThreshold = maxConnections * flags.MAX_CONNECTIONS_READINESS_THRESHOLD;
      const isReady = connectionCapacity < readinessThreshold;

      // ffmpeg snapshot — informational, doesn't fail health (TD-17). A
      // deadlocked ffmpeg is hard to detect from a single sample, so
      // exposing the children's pid/age lets operators correlate with
      // /metrics segment-count rates instead of false-positive 503ing.
      let ffmpeg = null;
      try {
        if (dependencies.recordingManager && typeof dependencies.recordingManager.ffmpegSnapshot === 'function') {
          ffmpeg = dependencies.recordingManager.ffmpegSnapshot();
        }
      } catch (_) { /* ignore — we already passed liveness */ }

      // Cluster status — exposes peer count and health for operators and
      // the distributed-core failure detector integration.
      let clusterStatus = 'unavailable';
      let clusterPeers = 0;
      const ca = dependencies.clusterAdapter;
      if (ca && ca._started) {
        try {
          const aliveNodes = ca.getAliveNodes();
          clusterPeers = Math.max(0, aliveNodes.length - 1);
          clusterStatus = clusterPeers >= 1 ? 'healthy' : 'degraded';
        } catch (_) {
          clusterStatus = 'unavailable';
          clusterPeers = 0;
        }
      }

      return res.json({
        nodeId,
        // Existing clients (WebServer.performHealthChecks at line 379, the
        // ops dashboard) check `.status === 'healthy'`, so preserve that
        // exact value on the happy path.
        status: 'healthy',
        ready: isReady,
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        cpu: Math.round(cpuPercent * 100) / 100,
        memory: Math.round(memPercent * 100) / 100,
        connections,
        router: routerInfo,
        transports: transportCounts,
        workers: probe.workers,
        redis: probe.redis || 'skipped',
        cluster: clusterStatus,
        peers: clusterPeers,
        ffmpeg,
        capacity: {
          current: connectionCapacity,
          max: maxConnections,
          threshold: Math.round(readinessThreshold),
          utilizationPercent: Math.round((connectionCapacity / maxConnections) * 100),
        },
        system: {
          platform: process.platform,
          version: process.version,
          pid: process.pid,
          memoryUsage: memUsage,
        },
      });
    } catch (err) {
      // Workers passed liveness, but assembling the metrics blob blew up.
      // Fail closed.
      return res.status(503).json({
        nodeId,
        status: 'unhealthy',
        failedWorker: null,
        reason: err && err.message ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    }
  };
}

module.exports = {
  createHealthHandler,
  probeWorkers,
  probeRedis,
  collectWorkers,
  PROBE_TIMEOUT_MS,
  CACHE_BUCKET_MS,
};
