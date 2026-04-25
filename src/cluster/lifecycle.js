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

function log(event, fields = {}) {
  // Structured one-line JSON so the event is greppable in pod logs and a
  // future log shipper can parse it without regex acrobatics.
  try {
    console.log(JSON.stringify({ event, ...fields, ts: new Date().toISOString() }));
  } catch (_) {
    console.log(`[lifecycle] ${event}`);
  }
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
  log('drain.started', { drainTimeoutMs });

  // Step 1: release ownership claims.
  let released = 0;
  let releaseFailures = 0;
  const ownership = deps.channelOwnership;
  if (ownership && typeof ownership.list === 'function' && typeof ownership.release === 'function') {
    let arns = [];
    try {
      arns = ownership.list() || [];
    } catch (err) {
      log('drain.list_failed', { error: err.message });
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

  // Step 1b (TD-16, phase 0 hook): when the distributed-core kernel lands
  // in deps.cluster, release every kernel-managed resource here too. The
  // kernel-side equivalent of channelOwnership.release(arn) above is
  // approximately:
  //
  //   if (deps.cluster) {
  //     await Promise.allSettled([
  //       deps.cluster.router.releaseAll(),    // ResourceRouter
  //       deps.cluster.election.deposeAll(),   // ClusterLeaderElection
  //       deps.cluster.lock.releaseAll(),      // DistributedLock
  //     ]);
  //     // Also signal node-leaving so peers don't have to wait for
  //     // FailureDetector's deadTimeout to mark us DEAD:
  //     await deps.cluster.cluster.signalLeaving();
  //   }
  //
  // Pre-kernel this is a no-op; lifecycle.test.js asserts the missing-deps
  // path is tolerated.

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

  log('drain.complete', {
    durationMs: Date.now() - startedAt,
    released,
    releaseFailures,
    recordingsRemaining,
    timedOut,
  });

  return { released, recordingsRemaining, timedOut };
}

module.exports = {
  gracefulShutdown,
  isDraining,
  _resetForTests,
};
