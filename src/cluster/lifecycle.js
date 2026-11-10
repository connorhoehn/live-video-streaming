/**
 * Pod lifecycle / graceful shutdown.
 *
 * This module centralises the drain step: flip a `draining` flag (so HTTP
 * handlers can 503 new WHIP/WHEP traffic and readiness fails), explicitly
 * release every channel-owner lease this pod holds, wait for client
 * sessions to leave and active recordings to finish flushing, then tell
 * the cluster we're leaving. createShutdownController() sequences that
 * with Application.shutdown() for src/server.js's signal handlers.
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


// Transport types that belong to a connected client (WHIP publisher or
// WHEP viewer). Recording, HLS and tap legs register plain transports in
// the same map; they end with the session, not with a client.
const CLIENT_TRANSPORT_TYPES = new Set(['producer', 'consumer']);

/**
 * Count transports held by connected clients. Reads
 * TransportManager.transports (Map<id, { type, ... }>).
 */
function countClientTransports(transportManager) {
  const map = transportManager && transportManager.transports;
  if (!map || typeof map.values !== 'function') return 0;
  let n = 0;
  for (const info of map.values()) {
    if (info && CLIENT_TRANSPORT_TYPES.has(info.type)) n += 1;
  }
  return n;
}

/**
 * Release every channel-ownership claim this pod holds, so a client that
 * reconnects lands on a pod that can claim the channel instead of being
 * proxied back here (and refused, since we're draining).
 *   - deps.channelOwnership: ChannelOwnershipRouter (list()/release(arn))
 *   - deps.channelRouter:    ChannelRouter, which holds the WHIP leases
 *                            (releaseAll()). After release its fence answers
 *                            'not-owner' and mesh fan-out of publishers still
 *                            on this pod continues.
 */
async function releaseOwnership(deps) {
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
  const router = deps.channelRouter;
  if (router && router !== ownership && typeof router.releaseAll === 'function') {
    try {
      await router.releaseAll();
    } catch (err) {
      log.warn({ err: err.message }, 'drain: channelRouter.releaseAll failed');
    }
  }
  return { released, releaseFailures };
}

/**
 * TD-16: release every kernel-managed resource so peers learn we're
 * leaving without waiting for FailureDetector's deadTimeout (~6s).
 * ClusterAdapter exposes the dcore handles via public getters.
 *
 * Runs AFTER the session wait: signalLeaving makes peers drop this pod
 * from membership and tear down their mesh pipes to it, which would cut
 * off cross-pod viewers of publishers that have not moved yet.
 *
 * Each release is best-effort and tolerates missing methods on the
 * dcore Cluster facade (signature drift between v0.x bumps).
 */
async function releaseKernel(deps) {
  const adapter = deps.clusterAdapter || deps._clusterAdapter;
  if (!adapter || !adapter.cluster) return false;
  const cluster = adapter.cluster;
  const ops = [];
  if (adapter.router && typeof adapter.router.releaseAll === 'function') {
    ops.push(['router.releaseAll', () => adapter.router.releaseAll()]);
  }
  // ClusterLeaderElection.deposeAll — depose all elections held by
  // SingletonManager so peers can immediately pick up the work.
  if (cluster.election && typeof cluster.election.deposeAll === 'function') {
    ops.push(['election.deposeAll', () => cluster.election.deposeAll()]);
  }
  if (adapter.lock && typeof adapter.lock.releaseAll === 'function') {
    ops.push(['lock.releaseAll', () => adapter.lock.releaseAll()]);
  }
  // signalLeaving: explicit "I'm gone" gossip event so peers update
  // their membership instantly instead of waiting for deadTimeout.
  if (cluster.clusterManager && typeof cluster.clusterManager.signalLeaving === 'function') {
    ops.push(['signalLeaving', () => cluster.clusterManager.signalLeaving()]);
  } else if (typeof cluster.signalLeaving === 'function') {
    ops.push(['signalLeaving', () => cluster.signalLeaving()]);
  }
  if (!ops.length) return false;
  const results = await Promise.allSettled(ops.map(([, fn]) => Promise.resolve().then(fn)));
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'rejected') {
      log.warn({ op: ops[i][0], err: r.reason && r.reason.message }, 'kernel drain step failed');
    }
  }
  return true;
}

/**
 * Poll until no client transports remain and no recording is active, or
 * `drainTimeoutMs` elapses. A recording whose publisher left finalizes on
 * its own (ffmpeg flush); the wait covers that.
 */
async function waitForSessions(deps, { drainTimeoutMs, pollIntervalMs }) {
  const rec = deps.recordingManager;
  const tm = deps.transportManager;
  const readRecordings = () => {
    if (!rec || typeof rec.activeCount !== 'function') return 0;
    try { return rec.activeCount() || 0; } catch (_) { return 0; }
  };
  const readSessions = () => {
    try { return countClientTransports(tm); } catch (_) { return 0; }
  };
  const deadline = Date.now() + drainTimeoutMs;
  let recordingsRemaining = readRecordings();
  let sessionsRemaining = readSessions();
  let timedOut = false;
  while (recordingsRemaining > 0 || sessionsRemaining > 0) {
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    recordingsRemaining = readRecordings();
    sessionsRemaining = readSessions();
  }
  return { recordingsRemaining, sessionsRemaining, timedOut };
}

/**
 * Drain this pod ahead of process exit.
 *
 * Steps:
 *   1. Mark the pod as draining: WHIP/WHEP POST handlers refuse new
 *      traffic and the readiness probe fails.
 *   2. Release every channel ownership claim (ChannelOwnershipRouter and
 *      ChannelRouter's WHIP leases) so reconnecting clients land elsewhere.
 *   3. Wait until client transports reach zero and active recordings have
 *      finalized, or `drainTimeoutMs` elapses.
 *   4. Release kernel resources and signal leaving to the cluster.
 *
 * Resilient: any single step's failure logs and proceeds; we never block
 * shutdown indefinitely because a dependency throws. Recordings still
 * active on timeout are finalized by Application.shutdown()
 * (RecordingManager.stopAll()).
 *
 * @param {object} deps - Application.dependencies (channelOwnership, channelRouter,
 *                        transportManager, recordingManager, clusterAdapter).
 * @param {object} [opts]
 * @param {number} [opts.drainTimeoutMs] - Max ms to wait for sessions to drain.
 *                                          Default: env DRAIN_TIMEOUT_MS or 20000.
 * @param {number} [opts.pollIntervalMs] - Ms between polls. Default 500.
 * @returns {Promise<{ released: number, recordingsRemaining: number,
 *   sessionsRemaining: number, timedOut: boolean, kernelReleased: boolean }>}
 */
async function gracefulShutdown(deps = {}, opts = {}) {
  const drainTimeoutMs =
    opts.drainTimeoutMs != null ? opts.drainTimeoutMs : drainTimeoutFromEnv();
  const pollIntervalMs = opts.pollIntervalMs != null ? opts.pollIntervalMs : 500;

  state.draining = true;

  const startedAt = Date.now();
  log.info({ drainTimeoutMs }, 'drain started');

  const { released, releaseFailures } = await releaseOwnership(deps);
  const { recordingsRemaining, sessionsRemaining, timedOut } =
    await waitForSessions(deps, { drainTimeoutMs, pollIntervalMs });
  const kernelReleased = await releaseKernel(deps);

  log.info({
    durationMs: Date.now() - startedAt,
    released,
    releaseFailures,
    kernelReleased,
    recordingsRemaining,
    sessionsRemaining,
    timedOut,
  }, 'drain complete');

  return { released, recordingsRemaining, sessionsRemaining, timedOut, kernelReleased };
}

function drainTimeoutFromEnv() {
  return parseInt(process.env.DRAIN_TIMEOUT_MS, 10) || 20000;
}

function teardownBudgetFromEnv() {
  return parseInt(process.env.SHUTDOWN_TEARDOWN_MS, 10) || 25000;
}

/**
 * Process-level shutdown sequencing for src/server.js.
 *
 * On the first SIGTERM/SIGINT (`onSignal`):
 *   1. arm a force-exit timer at drainTimeoutMs + teardownBudgetMs (exit 1)
 *   2. mark draining (WHIP/WHEP refuse new sessions, readiness fails) and
 *      stop worker respawns (workerPool.beginShutdown()); the workers keep
 *      serving the sessions being drained
 *   3. notifyClients() — stage-WS `server.going-away` and chat-WS
 *      `server:going-away` frames
 *   4. gracefulShutdown(): release ownership, wait for sessions and
 *      recordings (bounded by drainTimeoutMs), release kernel resources
 *   5. closeClientSockets() — close the stage and chat sockets (1001)
 *   6. app.shutdown() — finalize remaining recordings, stop HLS muxers,
 *      close workers, servers, Redis
 *   7. exit(0)
 * A second signal while that runs exits immediately with code 1.
 *
 * On a fatal error (`onFatal`, uncaughtException): arm a force-exit timer
 * at teardownBudgetMs, mark draining, run app.shutdown(), exit(1). If a
 * drain is already running its timer still bounds the process.
 *
 * @param {object} opts
 * @param {{ shutdown: Function, getDependencies?: Function }} opts.app
 * @param {Function} [opts.notifyClients]      - () => void, best-effort
 * @param {Function} [opts.closeClientSockets] - () => void, best-effort
 * @param {Function} [opts.exit=process.exit]
 * @param {number}   [opts.drainTimeoutMs]     - default env DRAIN_TIMEOUT_MS or 20000
 * @param {number}   [opts.teardownBudgetMs]   - default env SHUTDOWN_TEARDOWN_MS or 25000
 * @param {number}   [opts.pollIntervalMs=500]
 * @param {object}   [opts.logger]
 */
function createShutdownController(opts = {}) {
  const app = opts.app;
  const exit = opts.exit || ((code) => process.exit(code));
  const drainTimeoutMs = opts.drainTimeoutMs != null ? opts.drainTimeoutMs : drainTimeoutFromEnv();
  const teardownBudgetMs = opts.teardownBudgetMs != null ? opts.teardownBudgetMs : teardownBudgetFromEnv();
  const pollIntervalMs = opts.pollIntervalMs != null ? opts.pollIntervalMs : 500;
  const logger = opts.logger || log;

  let running = false;
  let exited = false;
  let forceTimer = null;

  function finish(code) {
    if (exited) return;
    exited = true;
    if (forceTimer) clearTimeout(forceTimer);
    exit(code);
  }

  function armForceExit(ms) {
    if (forceTimer) return;
    forceTimer = setTimeout(() => {
      logger.error({ forceExitMs: ms }, 'Shutdown exceeded budget, forcing exit');
      finish(1);
    }, ms);
    if (forceTimer.unref) forceTimer.unref();
  }

  function bestEffort(name, fn) {
    if (typeof fn !== 'function') return;
    try { fn(); } catch (err) { logger.warn({ step: name, err: err && err.message }, 'shutdown step failed'); }
  }

  function getDeps() {
    try {
      return typeof app.getDependencies === 'function' ? (app.getDependencies() || {}) : {};
    } catch (_) {
      return {};
    }
  }

  // Stop worker respawns for the rest of the process's life. Runs
  // synchronously in the signal handler, before anything awaits, so a
  // mediasoup-worker that exits on the same signal (a terminal Ctrl-C
  // reaches the whole process group) is not respawned mid-drain.
  function stopWorkerRespawn() {
    const pool = getDeps().workerPool;
    if (pool && typeof pool.beginShutdown === 'function') {
      bestEffort('workerPool.beginShutdown', () => pool.beginShutdown());
    }
  }

  async function onSignal(signal) {
    if (running) {
      logger.warn({ signal }, 'Second shutdown signal, exiting immediately');
      finish(1);
      return;
    }
    running = true;
    const forceExitMs = drainTimeoutMs + teardownBudgetMs;
    armForceExit(forceExitMs);
    markDraining();
    stopWorkerRespawn();
    logger.info({ signal, drainTimeoutMs, forceExitMs }, 'Received shutdown signal, draining');

    bestEffort('notifyClients', opts.notifyClients);
    try {
      await gracefulShutdown(getDeps(), { drainTimeoutMs, pollIntervalMs });
    } catch (err) {
      logger.error({ err: err && err.message }, 'Drain failed, continuing teardown');
    }
    bestEffort('closeClientSockets', opts.closeClientSockets);
    try {
      await app.shutdown();
    } catch (err) {
      logger.error({ err: err && err.message }, 'Error during shutdown');
    }
    finish(0);
  }

  async function onFatal(error) {
    logger.error({ err: error && error.message, stack: error && error.stack }, 'Uncaught exception');
    armForceExit(teardownBudgetMs);
    if (running) return; // a drain is already tearing down; its timer bounds it
    running = true;
    markDraining();
    stopWorkerRespawn();
    try {
      await app.shutdown();
    } catch (err) {
      logger.error({ err: err && err.message }, 'Error during shutdown');
    }
    finish(1);
  }

  return { onSignal, onFatal, drainTimeoutMs, teardownBudgetMs };
}

module.exports = {
  gracefulShutdown,
  createShutdownController,
  countClientTransports,
  isDraining,
  markDraining,
  _resetForTests,
};
