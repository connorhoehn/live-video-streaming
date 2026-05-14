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
 * Flip the draining flag without running the full graceful shutdown.
 * Intended for the k8s preStop hook — it pre-marks the pod as draining
 * BEFORE SIGTERM, so WHIP/WHEP handlers start 503'ing immediately and
 * the load balancer can rotate the pod out cleanly. SIGTERM arriving
 * later then drives the actual recording-flush + ownership-release
 * via `gracefulShutdown()`.
 */
function markDraining() {
  state.draining = true;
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

  // Step 1b (TD-16): release every kernel-managed resource so peers learn
  // we're leaving without waiting for FailureDetector's deadTimeout (~6s).
  // ClusterAdapter exposes the dcore handles via public getters.
  //
  // Each release is best-effort and tolerates missing methods on the
  // dcore Cluster facade (signature drift between v0.x bumps). The release
  // calls fire in parallel — none depend on the others — and any error
  // is logged but not thrown, since this is a shutdown path.
  let kernelReleased = false;
  const adapter = deps.clusterAdapter || deps._clusterAdapter;
  if (adapter && adapter.cluster) {
    const cluster = adapter.cluster;
    const ops = [];
    if (adapter.router && typeof adapter.router.releaseAll === 'function') {
      ops.push(['router.releaseAll', adapter.router.releaseAll()]);
    }
    // ClusterLeaderElection.deposeAll — depose all elections held by
    // SingletonManager so peers can immediately pick up the work.
    // SingletonManager.stop() in app.js shutdown handles this via per-group
    // election.stop(); kernel-side deposeAll() is the symmetric equivalent
    // when SingletonManager isn't running (legacy mode).
    if (cluster.election && typeof cluster.election.deposeAll === 'function') {
      ops.push(['election.deposeAll', cluster.election.deposeAll()]);
    }
    if (adapter.lock && typeof adapter.lock.releaseAll === 'function') {
      ops.push(['lock.releaseAll', adapter.lock.releaseAll()]);
    }
    // signalLeaving: explicit "I'm gone" gossip event so peers update
    // their membership instantly instead of waiting for deadTimeout.
    if (cluster.clusterManager && typeof cluster.clusterManager.signalLeaving === 'function') {
      ops.push(['signalLeaving', cluster.clusterManager.signalLeaving()]);
    } else if (typeof cluster.signalLeaving === 'function') {
      ops.push(['signalLeaving', cluster.signalLeaving()]);
    }
    if (ops.length) {
      const results = await Promise.allSettled(ops.map(([, p]) => Promise.resolve(p)));
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        const name = ops[i][0];
        if (r.status === 'rejected') {
          log.warn({ op: name, err: r.reason && r.reason.message }, 'kernel drain step failed');
        }
      }
      kernelReleased = true;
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
    kernelReleased,
    recordingsRemaining,
    timedOut,
  }, 'drain complete');

  return { released, recordingsRemaining, timedOut, kernelReleased };
}

module.exports = {
  gracefulShutdown,
  isDraining,
  markDraining,
  _resetForTests,
};
