/**
 * Pod lifecycle / graceful shutdown.
 *
 * On SIGTERM today, the Node process simply exits. Peers only discover the
 * pod is gone when its 30s ownership/registry TTLs expire — every rolling
 * restart looks like a mass failure to whatever failure detector observes
 * the cluster.
 *
 * This module centralises the drain step: flip a `draining` flag (so HTTP
 * handlers can 503 new WHIP/WHEP traffic), explicitly release every
 * `channel:owner:<arn>` claim this pod holds, and wait briefly for active
 * recordings to finish flushing before the process exits.
 *
 * See: docs/proposals/distributed-core-integration/MIGRATION-READINESS.md §3
 */

const log = require('../log').child({ subsystem: 'lifecycle' });

const state = {
  draining: false,
};

function isDraining() {
  return state.draining;
}

/**
 * Reset the drain flag. Test-only; production code never un-drains a pod.
 */
function _resetForTests() {
  state.draining = false;
}


/**
 * Drain this pod ahead of process exit.
 *
 * Steps:
 *   1. Mark the pod as draining so WHIP/WHEP POST handlers reject new traffic.
 *   2. Release every channel ownership claim held by this pod (so peers
 *      stop redirecting ARN-scoped reqs at us before our TTL expires).
 *   3. Poll RecordingManager.activeCount() until 0 or `drainTimeoutMs` ms
 *      elapse — gives ffmpeg a chance to flush its trailing fragment.
 *
 * Resilient: any single step's failure logs and proceeds; we never block
 * shutdown indefinitely because a dependency throws.
 *
 * @param {object} deps - Application.dependencies (channelOwnership, recordingManager).
 * @param {object} [opts]
 * @param {number} [opts.drainTimeoutMs] - Max ms to wait for recordings to drain.
 *                                          Default: env DRAIN_TIMEOUT_MS or 20000.
 * @param {number} [opts.pollIntervalMs] - Ms between activeCount() polls. Default 500.
 * @returns {Promise<{ released: number, recordingsRemaining: number, timedOut: boolean }>}
 */
async function gracefulShutdown(deps = {}, opts = {}) {
  const drainTimeoutMs =
    opts.drainTimeoutMs != null
      ? opts.drainTimeoutMs
      : parseInt(process.env.DRAIN_TIMEOUT_MS, 10) || 20000;
  const pollIntervalMs = opts.pollIntervalMs != null ? opts.pollIntervalMs : 500;

  state.draining = true;

  const startedAt = Date.now();
  log.info({ drainTimeoutMs }, 'drain started');

  // Step 1: release ownership claims.
  let released = 0;
  let releaseFailures = 0;
  const ownership = deps.channelOwnership;
  if (ownership && typeof ownership.list === 'function' && typeof ownership.release === 'function') {
    let arns = [];
    try {
      arns = ownership.list() || [];
    } catch (err) {
      log.warn({ err: err.message }, 'drain: list failed');
    }
    // Release in parallel — these are independent Redis ops, no need to
    // serialise. Promise.allSettled so one failure doesn't abort the rest.
    const results = await Promise.allSettled(
      arns.map((arn) => Promise.resolve(ownership.release(arn)))
    );
    for (const r of results) {
      if (r.status === 'fulfilled') released += 1;
      else releaseFailures += 1;
    }
  }

  // Step 1b: release distributed-core resources and signal graceful leave.
  const ca = deps.clusterAdapter;
  if (ca && ca._started && ca.cluster) {
    try {
      const router = ca.cluster.router;
      if (router && typeof router.releaseAll === 'function') {
        await router.releaseAll();
        log.info('drain: released all cluster resources');
      }
    } catch (err) {
      log.warn({ err: err.message }, 'drain: releaseAll failed');
    }
    try {
      const cm = ca.cluster.clusterManager;
      if (cm && typeof cm.leaveCluster === 'function') {
        await cm.leaveCluster();
        log.info('drain: signalled graceful cluster leave');
      }
    } catch (err) {
      log.warn({ err: err.message }, 'drain: leaveCluster failed');
    }
  }

  // Step 2: wait for recordings to finish.
  let recordingsRemaining = 0;
  let timedOut = false;
  const rec = deps.recordingManager;
  if (rec && typeof rec.activeCount === 'function') {
    const deadline = Date.now() + drainTimeoutMs;
    while (true) {
      try {
        recordingsRemaining = rec.activeCount();
      } catch (_) {
        recordingsRemaining = 0;
      }
      if (recordingsRemaining <= 0) break;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  log.info({
    durationMs: Date.now() - startedAt,
    released,
    releaseFailures,
    recordingsRemaining,
    timedOut,
  }, 'drain complete');

  return { released, recordingsRemaining, timedOut };
}

module.exports = {
  gracefulShutdown,
  isDraining,
  _resetForTests,
};
