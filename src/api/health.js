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

const { sampleProcessCpu: sampleCpuRate } = require('../utils/cpuRate');

const PROBE_TIMEOUT_MS = 1000;
const CACHE_BUCKET_MS = 2000;

/** Collect mediasoup workers from the dependencies bag. Multiple shapes
 *  exist in this codebase:
 *    - `workerPool.workers[]` (hub#1334; the primary source post-wiring)
 *    - single `worker` (legacy / backward-compat alias)
 *    - `workers[]` array on deps (older test fixtures)
 *    - `routerManager.workers[]` (RouterManager's view)
 *  Dedupe by pid so the same worker referenced from multiple sources
 *  doesn't get probed twice. */
function collectWorkers(deps) {
  const seen = new Map();
  const add = (w) => {
    if (!w || typeof w !== 'object') return;
    const key = w.pid != null ? w.pid : w;
    if (!seen.has(key)) seen.set(key, w);
  };

  if (deps) {
    // hub#1334: workerPool is the primary source. /api/health must
    // iterate every worker — a wedged worker on index 3 fails the pod
    // regardless of whether worker[0] is healthy.
    if (deps.workerPool && Array.isArray(deps.workerPool.workers)) {
      deps.workerPool.workers.forEach(add);
    }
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
      // Percent of one core since the previous sample — not the cumulative
      // CPU seconds ×100 it used to be (src/utils/cpuRate.js).
      const cpuRate = sampleCpuRate();
      const memUsage = process.memoryUsage();
      const memPercent = (memUsage.heapUsed / memUsage.heapTotal) * 100;

      const connections = dependencies.peerManager
        ? dependencies.peerManager.getActivePeerCount()
        : 0;

      const routerInfo = dependencies.router
        ? { id: dependencies.router.id, closed: dependencies.router.closed }
        : null;

      let workerPlacement = null;
      try {
        const pool = dependencies.workerPool;
        if (pool && typeof pool.getLoadSnapshot === 'function') {
          workerPlacement = {
            policy: typeof pool.getPlacementPolicy === 'function' ? pool.getPlacementPolicy() : null,
            perWorker: pool.getLoadSnapshot(),
          };
        }
      } catch (_) { workerPlacement = null; }

      const transportCounts = dependencies.transportManager
        ? {
            producers: dependencies.transportManager.getProducerCount(),
            consumers: dependencies.transportManager.getConsumerCount(),
            transports: dependencies.transportManager.getTransportCount(),
          }
        : {};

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

      return res.json({
        nodeId,
        // Existing clients (WebServer.performHealthChecks at line 379, the
        // ops dashboard) check `.status === 'healthy'`, so preserve that
        // exact value on the happy path.
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        cpu: cpuRate.percent,
        cpuWindowMs: cpuRate.windowMs,
        memory: Math.round(memPercent * 100) / 100,
        connections,
        router: routerInfo,
        transports: transportCounts,
        // Number of mediasoup workers that passed the probe.
        workers: probe.workers,
        // Per-worker placement balance (rooms + transports per mediasoup
        // worker) so an operator can see whether load is spread. Its own
        // key: it once shared `workers` with the count above and was
        // silently overwritten.
        workerPlacement,
        redis: probe.redis || 'skipped',
        ffmpeg,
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

// ── Liveness / readiness ────────────────────────────────────────────────
//
// Kubernetes probes, unauthenticated. Bodies carry only a status and a
// coarse reason code — no pids, counts, hostnames or error messages.
//
//   liveness  (GET /api/health/live, and GET /api/health):
//     the process answers and its mediasoup workers are alive. A worker
//     slot that died and is still inside its respawn window does not fail
//     liveness; one whose respawn retries are exhausted (or that has been
//     down past WORKER_RESPAWN_DEADLINE_MS) does, as does a worker that
//     does not answer within PROBE_TIMEOUT_MS. Redis is deliberately NOT
//     part of liveness: a Redis outage must not restart the whole fleet.
//
//   readiness (GET /api/health/ready):
//     liveness holds AND every worker slot is live AND the app finished
//     booting AND the cluster adapter has joined AND the pod is not
//     draining AND the channel Redis client is connected and answers PING.
//
// Reason codes: no_workers, worker_failed, worker_unresponsive,
// worker_respawning, starting, draining, cluster_not_joined,
// redis_unavailable, probe_error.

/** Round-trip one worker (getResourceUsage, then getDump). Resolves true/false. */
async function workerAnswers(w) {
  if (!w || w.closed) return false;
  try {
    if (typeof w.getResourceUsage === 'function') {
      const r = await withTimeout(w.getResourceUsage(), PROBE_TIMEOUT_MS, 'getResourceUsage');
      if (!r.ok) return false;
    }
    if (typeof w.getDump === 'function') {
      const r = await withTimeout(w.getDump(), PROBE_TIMEOUT_MS, 'getDump');
      if (!r.ok) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Worker verdict for both probes.
 * @returns {Promise<{ alive: boolean, allLive: boolean, reason?: string }>}
 */
async function evaluateWorkers(deps) {
  const pool = deps && deps.workerPool;
  if (pool && typeof pool.getHealth === 'function') {
    const h = pool.getHealth();
    if (h.total === 0) return { alive: false, allLive: false, reason: 'no_workers' };
    if (!h.alive) return { alive: false, allLive: false, reason: 'worker_failed' };
    const live = (pool.workers || []).filter((w) => w && !w.closed);
    const answers = await Promise.all(live.map(workerAnswers));
    if (answers.some((ok) => !ok)) return { alive: false, allLive: false, reason: 'worker_unresponsive' };
    return h.allLive ? { alive: true, allLive: true } : { alive: true, allLive: false, reason: 'worker_respawning' };
  }
  const workers = collectWorkers(deps);
  if (workers.length === 0) return { alive: false, allLive: false, reason: 'no_workers' };
  if (workers.some((w) => w.closed)) return { alive: false, allLive: false, reason: 'worker_failed' };
  const answers = await Promise.all(workers.map(workerAnswers));
  if (answers.some((ok) => !ok)) return { alive: false, allLive: false, reason: 'worker_unresponsive' };
  return { alive: true, allLive: true };
}

/** Channel Redis verdict: connected flag, then PING within PROBE_TIMEOUT_MS. */
async function redisReady(deps) {
  const rms = deps && deps.channelRedis;
  if (!rms || !rms.client || rms.connected !== true) return false;
  try {
    const r = await withTimeout(rms.client.ping(), PROBE_TIMEOUT_MS, 'redis.ping');
    return r.ok;
  } catch (_) {
    return false;
  }
}

/** True once the dcore cluster adapter has started (joined gossip). */
function clusterJoined(deps) {
  const adapter = deps && (deps.clusterAdapter || deps._clusterAdapter);
  if (!adapter) return false;
  if (typeof adapter.isStarted === 'function') return Boolean(adapter.isStarted());
  return adapter._started === true;
}

/**
 * Build the liveness/readiness evaluators. Worker and Redis round-trips
 * are cached per CACHE_BUCKET_MS bucket so kubelet bursts don't hammer
 * them; the draining / booting / cluster flags are read on every call so
 * a drain takes the pod out of rotation on the next probe.
 *
 * @param {object} deps - Application dependencies (workerPool, channelRedis,
 *                        clusterAdapter, app).
 * @param {object} [opts]
 * @param {{ isDraining: Function }} [opts.lifecycle]
 * @param {Function} [opts.now]
 */
function createProbes(deps = {}, opts = {}) {
  const lifecycle = opts.lifecycle || require('../cluster/lifecycle');
  const now = opts.now || Date.now;
  const cache = new Map(); // key -> { bucket, promise }

  function cached(key, fn) {
    const bucket = (now() / CACHE_BUCKET_MS) | 0;
    const hit = cache.get(key);
    if (hit && hit.bucket === bucket) return hit.promise;
    const promise = Promise.resolve().then(fn);
    cache.set(key, { bucket, promise });
    return promise;
  }

  async function liveness() {
    try {
      const w = await cached('workers', () => evaluateWorkers(deps));
      return w.alive ? { ok: true } : { ok: false, reason: w.reason };
    } catch (_) {
      return { ok: false, reason: 'probe_error' };
    }
  }

  async function readiness() {
    try {
      if (lifecycle.isDraining()) return { ok: false, reason: 'draining' };
      const app = deps.app;
      if (app && app.isInitialized === false) return { ok: false, reason: 'starting' };
      const w = await cached('workers', () => evaluateWorkers(deps));
      if (!w.alive || !w.allLive) return { ok: false, reason: w.reason || 'worker_failed' };
      if (!clusterJoined(deps)) return { ok: false, reason: 'cluster_not_joined' };
      const redisOk = await cached('redis', () => redisReady(deps));
      if (!redisOk) return { ok: false, reason: 'redis_unavailable' };
      // Do not take traffic until peers can verify tokens this pod signs.
      if (!require('../auth/keys').signingKeysReady()) return { ok: false, reason: 'signing_keys_unpublished' };
      // Re-check: a drain may have started while the probes were in flight.
      if (lifecycle.isDraining()) return { ok: false, reason: 'draining' };
      return { ok: true };
    } catch (_) {
      return { ok: false, reason: 'probe_error' };
    }
  }

  return { liveness, readiness };
}

function probeHandler(probe) {
  return async function (req, res) {
    const verdict = await probe();
    res.set('Cache-Control', 'no-store');
    if (verdict.ok) return res.json({ status: 'ok' });
    return res.status(503).json({ status: 'unavailable', reason: verdict.reason });
  };
}

module.exports = {
  createHealthHandler,
  createProbes,
  probeHandler,
  evaluateWorkers,
  probeWorkers,
  probeRedis,
  collectWorkers,
  PROBE_TIMEOUT_MS,
  CACHE_BUCKET_MS,
};
