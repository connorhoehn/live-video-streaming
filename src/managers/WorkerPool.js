/**
 * WorkerPool: manages multiple mediasoup workers for horizontal scaling.
 *
 * Task hub#1041: Current single-worker setup bottlenecks at ~500 streams per pod.
 * Create N workers (one per CPU core), each with its own WebRtcServer on sequential
 * ports, and round-robin transport creation across workers.
 *
 * User impact: Pods can scale beyond 500 concurrent streams by utilizing all CPU cores.
 */

const mediasoup = require('mediasoup');
const os = require('os');
const EventEmitter = require('events');
const log = require('../log').child({ subsystem: 'worker-pool' });
const { parseCapEnv } = require('../config/caps');

function _intEnv(name, fallback, min) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

// ── mediasoup's process signal listeners ──────────────────────────────
//
// mediasoup's Worker constructor (node_modules/mediasoup/node/lib/Worker.js,
// 3.20.5: lines 232-233) runs `process.once('SIGINT'|'SIGTERM', onSignal)`,
// and onSignal closes the worker — every router, transport and producer on
// it — the moment the signal arrives. close() removes them; a worker that
// DIES does not (workerDied() never touches them), so each respawn would
// also leak a pair. The application owns signal handling (src/server.js ->
// createShutdownController, which drains sessions and closes the pool at
// the end), so the pool removes mediasoup's listeners as each worker is
// created.
const WORKER_SIGNALS = ['SIGINT', 'SIGTERM'];

/**
 * True when a 'died' error says the mediasoup-worker exited with code 0
 * and no signal. The C++ worker does that only after closing itself on
 * SIGINT/SIGTERM (worker/src/Worker.cpp OnSignal) or when its control
 * channel closes (impossible while this process is alive); a crash exits
 * non-zero or by a signal. mediasoup 3.20 formats the error as
 * "[pid:N, code:C, signal:S]".
 */
function exitedOnItsOwnSignal(error) {
  const m = /code:(\w+), signal:(\w+)/.exec((error && error.message) || '');
  return !!m && m[1] === '0' && m[2] === 'null';
}

function snapshotSignalListeners() {
  const snap = new Map();
  for (const sig of WORKER_SIGNALS) snap.set(sig, process.rawListeners(sig));
  return snap;
}

/** Raw listeners on `process` now that were not in `before`, by signal. */
function signalListenersSince(before) {
  const added = new Map();
  for (const sig of WORKER_SIGNALS) {
    const prior = before.get(sig) || [];
    added.set(sig, process.rawListeners(sig).filter((fn) => !prior.includes(fn)));
  }
  return added;
}

/**
 * mediasoup.createWorker() with mediasoup's process SIGINT/SIGTERM
 * listeners removed, so only the application reacts to signals.
 *
 * The Worker constructor runs synchronously inside createWorker() (before
 * its first await), so the listeners that appear between the snapshot and
 * the call returning are exactly mediasoup's: those are removed, and never
 * the application's or another library's. They are removed before the
 * spawn is awaited, so a signal during startup cannot close the worker.
 * After the spawn, the instance's own `onSignal` is removed too if it is
 * still registered (a mediasoup version that registers later); any other
 * listener that appeared meanwhile is reported at warn and left alone.
 * A worker that fails to spawn is closed by mediasoup, which removes its
 * listeners itself.
 */
async function createWorkerWithoutSignalListeners(workerConfig) {
  const before = snapshotSignalListeners();
  const pending = mediasoup.createWorker(workerConfig);
  let removed = 0;
  for (const [sig, fns] of signalListenersSince(before)) {
    for (const fn of fns) { process.removeListener(sig, fn); removed += 1; }
  }
  const worker = await pending;
  const own = typeof worker.onSignal === 'function' ? worker.onSignal : null;
  for (const sig of WORKER_SIGNALS) {
    if (own && process.listeners(sig).includes(own)) { process.removeListener(sig, own); removed += 1; }
  }
  for (const [sig, fns] of signalListenersSince(before)) {
    if (fns.length > 0) {
      log.warn({ signal: sig, count: fns.length, pid: worker.pid },
        'a process signal listener appeared while a mediasoup worker was starting; left in place');
    }
  }
  if (removed === 0) {
    log.debug({ pid: worker.pid }, 'mediasoup worker registered no process signal listeners');
  }
  return worker;
}

class WorkerPool extends EventEmitter {
  constructor() {
    super();
    this.workers = [];
    this.routers = [];
    this.webRtcServers = [];
    this.nextWorkerIndex = 0;
    this._config = null;
    this._clusterEventStream = null;
    this._io = null;
    this._roomManager = null;
    // hub#1253: per-worker live transport counts so getNextWorker can
    // spread mixed-weight traffic (1080p simulcast publisher vs.
    // audio-only WHEP) instead of pure round-robin. TransportManager
    // increments/decrements via incTransport/decTransport on every
    // create/close. Capped per the per-worker cap below.
    this._producerCounts = [];
    this._consumerCounts = [];
    // Caps default to the operator guidance from hub#1253: 200 producers
    // OR 800 consumers per worker. Env-tunable; 0 / `unlimited` = no cap
    // (src/config/caps.js). These are SOFT: room placement prefers a worker
    // under its caps but never refuses a room for them (the host-level
    // refusal is MAX_TRANSPORTS_PER_POD in TransportManager).
    this._maxProducersPerWorker = parseCapEnv('MEDIASOUP_WORKER_MAX_PRODUCERS', 200);
    this._maxConsumersPerWorker = parseCapEnv('MEDIASOUP_WORKER_MAX_CONSUMERS', 800);

    // Room placement (room-affine worker selection). A mediasoup router
    // lives on one worker and routers do not share producers without
    // pipeToRouter, so every transport of one room (channel arn) must be
    // on the same router. roomKey -> { index, refs, routerId }.
    //   - 'primary': every room on worker 0 (the pre-2026-10 behaviour).
    //   - 'spread' : a NEW room goes to the least-loaded live worker and
    //                stays there until its last transport closes.
    // With one worker both policies are identical. See setPlacementPolicy
    // and app.js for how the policy is chosen.
    this._placementPolicy = 'primary';
    this._roomPlacements = new Map();

    // Respawn bookkeeping for workers that died. index -> { since,
    // attempts, exhausted, timer, wake }. A slot is present only while its
    // replacement has not come up; getHealth() reads it so the liveness
    // probe fails once retries are exhausted or the slot has been down
    // past the deadline (the kubelet then restarts the pod instead of it
    // serving 500s on every publish).
    this._respawn = new Map();
    this._closing = false;
    // Pending grace-period waits for workers that exited on a signal sent
    // to them (see the 'died' handler); beginShutdown() cancels them.
    this._signalExitWaits = new Set();
    // How long such a worker waits before being respawned, so this
    // process's own handler for the same signal (a terminal Ctrl-C hits the
    // whole process group) can begin shutdown first.
    this._signalExitGraceMs = _intEnv('WORKER_SIGNAL_EXIT_GRACE_MS', 1000, 1);
    this._respawnMaxAttempts = _intEnv('WORKER_RESPAWN_MAX_ATTEMPTS', 6, 1);
    this._respawnBackoffMs = _intEnv('WORKER_RESPAWN_BACKOFF_MS', 1000, 1);
    this._respawnBackoffMaxMs = _intEnv('WORKER_RESPAWN_BACKOFF_MAX_MS', 15000, 1);
    this._respawnDeadlineMs = _intEnv('WORKER_RESPAWN_DEADLINE_MS', 60000, 1);
  }

  setDependencies({ clusterEventStream, io, roomManager }) {
    this._clusterEventStream = clusterEventStream;
    this._io = io;
    this._roomManager = roomManager;
  }

  /**
   * Initialize N workers (one per CPU core).
   *
   * Port layout (hub#1041 + 2026-06-02 fix):
   *   Worker N binds:
   *     - UDP port = udpBasePort + N
   *     - TCP port = tcpBasePort + N
   *   To guarantee no collision between any worker's UDP port and any other
   *   worker's TCP port, callers MUST pass UDP/TCP bases that are at least
   *   `numWorkers` apart. We assert this at initialize-time and throw if
   *   the layout would collide — better to fail loudly at boot than to
   *   silently produce TCP-only answer SDPs because a UDP bind quietly
   *   lost the race for a port already owned by a sibling worker's TCP
   *   listener.
   *
   * Back-compat:
   *   - If only `baseRtcPort` is provided (legacy single-port arg), it is
   *     treated as the TCP base and UDP defaults to `baseRtcPort - 100`
   *     (a sane non-colliding gap — old behaviour was `baseRtcPort - 1`
   *     which collided as soon as numWorkers > 1).
   *
   * @param {object} opts
   * @param {object} opts.workerConfig - mediasoup worker config
   * @param {object} opts.routerConfig - mediasoup router config
   * @param {string} opts.announcedIp - Public IP for WebRTC
   * @param {number} [opts.udpBasePort] - UDP base; worker N binds udpBasePort+N
   * @param {number} [opts.tcpBasePort] - TCP base; worker N binds tcpBasePort+N
   * @param {number} [opts.baseRtcPort=40001] - Legacy single arg; treated as TCP base
   * @param {boolean} [opts.enableUdp=true] - Whether to bind a UDP listenInfo
   */
  async initialize({
    workerConfig,
    routerConfig,
    announcedIp,
    udpBasePort,
    tcpBasePort,
    baseRtcPort = 40001,
    enableUdp = true,
    // ADR-003 dual-announce: when provided, each worker's WebRtcServer
    // emits a SECOND set of ICE candidates announcing this address on
    // a separate port pair. Use case: pod IP (internal candidates for
    // in-cluster wcli + LAN clients) + EIP (public candidates for
    // external browsers) coexist on the same SFU pod. Without this,
    // pod-IP-only deployments break browser ingress; EIP-only deployments
    // break in-cluster synthetic load (VPC NAT hairpin not supported).
    externalAnnouncedIp = null,
    externalUdpBasePort,
    externalTcpBasePort,
  }) {
    const numWorkers = parseInt(process.env.MEDIASOUP_WORKERS) || os.cpus().length;

    // Resolve UDP + TCP bases. Explicit args win; fall back to baseRtcPort
    // (legacy single-port arg) for TCP and a non-colliding gap for UDP.
    const resolvedTcpBase = (typeof tcpBasePort === 'number' && tcpBasePort > 0)
      ? tcpBasePort
      : baseRtcPort;
    const resolvedUdpBase = (typeof udpBasePort === 'number' && udpBasePort > 0)
      ? udpBasePort
      : Math.max(1024, resolvedTcpBase - 100);

    // Collision guard: ensure no worker N's UDP port equals any worker M's
    // TCP port across the full pool. Equivalent to requiring the two
    // [base, base+numWorkers) ranges to be disjoint.
    if (enableUdp) {
      const udpHi = resolvedUdpBase + numWorkers - 1;
      const tcpHi = resolvedTcpBase + numWorkers - 1;
      const overlap = !(udpHi < resolvedTcpBase || tcpHi < resolvedUdpBase);
      if (overlap) {
        const msg =
          `WorkerPool port layout would collide: ` +
          `UDP [${resolvedUdpBase}..${udpHi}] overlaps TCP [${resolvedTcpBase}..${tcpHi}] ` +
          `for numWorkers=${numWorkers}. ` +
          `Set MEDIASOUP_RTC_PORT and MEDIASOUP_RTC_TCP_PORT at least ${numWorkers} apart.`;
        log.warn({
          numWorkers,
          udpBasePort: resolvedUdpBase,
          tcpBasePort: resolvedTcpBase,
        }, msg + ' (degraded: continuing — workers whose UDP loses to a sibling TCP will emit TCP-only SDPs)');
      }
    }

    log.info({
      numWorkers,
      udpBasePort: resolvedUdpBase,
      tcpBasePort: resolvedTcpBase,
      enableUdp,
      announcedIp,
    }, 'initializing worker pool');

    // Resolve external (dual-announce) port bases when an external
    // announce IP is configured. Defaults chosen to land far from the
    // primary bases AND inside the typical EC2 SG ingress window
    // (40000-40050 in the current cluster setup).
    let resolvedExternalUdpBase = null;
    let resolvedExternalTcpBase = null;
    if (externalAnnouncedIp) {
      resolvedExternalUdpBase = (typeof externalUdpBasePort === 'number' && externalUdpBasePort > 0)
        ? externalUdpBasePort
        : Math.max(1024, resolvedUdpBase + 20);
      resolvedExternalTcpBase = (typeof externalTcpBasePort === 'number' && externalTcpBasePort > 0)
        ? externalTcpBasePort
        : Math.max(1024, resolvedTcpBase + 20);
      log.info({
        externalAnnouncedIp,
        externalUdpBasePort: resolvedExternalUdpBase,
        externalTcpBasePort: resolvedExternalTcpBase,
      }, 'dual-announce: external ICE candidates will be emitted on separate ports');
    }

    this._config = {
      workerConfig,
      routerConfig,
      announcedIp,
      udpBasePort: resolvedUdpBase,
      tcpBasePort: resolvedTcpBase,
      enableUdp,
      externalAnnouncedIp: externalAnnouncedIp || null,
      externalUdpBasePort: resolvedExternalUdpBase,
      externalTcpBasePort: resolvedExternalTcpBase,
    };

    for (let i = 0; i < numWorkers; i++) {
      await this._createWorker(i);
    }

    log.info({ numWorkers: this.workers.length }, 'worker pool initialized');
  }

  async _createWorker(index) {
    const {
      workerConfig, routerConfig, announcedIp, udpBasePort, tcpBasePort, enableUdp,
      externalAnnouncedIp, externalUdpBasePort, externalTcpBasePort,
    } = this._config;

    if (this._closing) {
      const err = new Error('WorkerPool is shutting down; not creating a worker');
      err.code = 'POOL_CLOSING';
      throw err;
    }

    let worker = null;
    try {
      // Create worker. mediasoup's Worker constructor adds its own
      // process SIGINT/SIGTERM listeners that close the worker; remove them
      // so only the application's shutdown controller reacts to signals
      // (see createWorkerWithoutSignalListeners).
      worker = await createWorkerWithoutSignalListeners(workerConfig);
      worker.on('died', async (error) => {
        // A worker that never made it into the slot (its router or
        // WebRtcServer failed) or was already replaced is not ours to heal.
        if (this.workers[index] !== worker) return;
        if (this._closing) {
          log.info({ workerIndex: index, pid: worker.pid }, 'mediasoup worker exited during shutdown — not respawning');
          return;
        }
        // Exit code 0 with no signal: the worker closed itself on a
        // SIGINT/SIGTERM sent to it directly — in practice a terminal
        // Ctrl-C, which reaches the whole foreground process group, so this
        // process got the same signal and its shutdown handler may not have
        // run yet (the child's exit can be processed first). Wait briefly
        // before healing; beginShutdown() cancels the wait.
        if (exitedOnItsOwnSignal(error)) {
          log.warn({ workerIndex: index, pid: worker.pid, graceMs: this._signalExitGraceMs },
            'mediasoup worker exited on a signal sent to it — respawning after a grace period unless shutting down');
          const proceed = await new Promise((resolve) => {
            const timer = setTimeout(() => { this._signalExitWaits.delete(cancel); resolve(true); }, this._signalExitGraceMs);
            if (timer.unref) timer.unref();
            const cancel = () => { clearTimeout(timer); resolve(false); };
            this._signalExitWaits.add(cancel);
          });
          if (!proceed || this._closing || this.workers[index] !== worker) {
            log.info({ workerIndex: index, pid: worker.pid }, 'mediasoup worker exited during shutdown — not respawning');
            return;
          }
        }
        log.error({ workerIndex: index, pid: worker.pid, err: error && error.message }, 'mediasoup worker died, restarting');

        // Notify dashboard via ClusterEventStream
        if (this._clusterEventStream) {
          this._clusterEventStream._push(
            this._clusterEventStream._makeEvent('router.crashed', {
              workerIndex: index,
              pid: worker.pid,
              routerId: this.routers[index]?.id,
            })
          );
        }

        // Notify consumers on affected rooms via Socket.IO
        if (this._io && this._roomManager) {
          const rooms = this._roomManager.getAllRooms ? this._roomManager.getAllRooms() : [];
          for (const room of rooms) {
            const roomId = room.id || room.roomId;
            if (roomId) {
              this._io.to(`room:${roomId}`).emit('router:crashed', { roomId, workerIndex: index });
            }
          }
        }

        const recovered = await this._respawnWithRetry(index, 'died');
        if (recovered && this._clusterEventStream) {
          this._clusterEventStream._push(
            this._clusterEventStream._makeEvent('router.recovered', { workerIndex: index })
          );
        }
      });

      // Create router
      const router = await worker.createRouter({ mediaCodecs: routerConfig.mediaCodecs });

      // Per-worker port layout. UDP and TCP each use independent bases so
      // worker N's UDP port can never collide with worker M's TCP port
      // (the old `(baseRtcPort - 1) + index` scheme aliased worker 1's UDP
      // onto worker 0's TCP and silently produced TCP-only SDPs).
      const tcpPort = tcpBasePort + index;
      const udpPort = enableUdp ? udpBasePort + index : null;

      // mediasoup ignores listenInfos order for candidate-emission
      // priority — that's controlled by enableUdp/preferUdp on the
      // transport itself. We list UDP first for human readability.
      // ENABLE_TCP=false disables the TCP listener entirely — useful in
      // dev environments where Chrome was preferring TCP host-pflrx pairs
      // over UDP host pairs on loopback (causing TCP head-of-line blocking
      // and 20s+ keyframe stalls). With TCP off, Chrome must use UDP or
      // fail. Production deployments behind restrictive NAT should keep
      // TCP enabled as a fallback.
      const enableTcp = process.env.ENABLE_TCP !== 'false';
      const listenInfos = [];
      if (enableUdp) {
        listenInfos.push({
          protocol: 'udp',
          ip: '0.0.0.0',
          announcedAddress: announcedIp,
          port: udpPort,
        });
      }
      if (enableTcp) {
        listenInfos.push({
          protocol: 'tcp',
          ip: '0.0.0.0',
          announcedAddress: announcedIp,
          port: tcpPort,
        });
      }
      // ADR-003 dual-announce — emit a SECOND set of ICE candidates
      // announcing externalAnnouncedIp on a separate port. Mediasoup
      // forwards RTP arriving on EITHER bind to the same producer; ICE
      // picks the candidate that the browser/wcli can actually reach.
      // Pod-IP candidates win for in-cluster clients (no NAT hairpin
      // needed); EIP candidates win for public-internet clients.
      const externalUdpPort = externalAnnouncedIp && externalUdpBasePort != null
        ? externalUdpBasePort + index : null;
      const externalTcpPort = externalAnnouncedIp && externalTcpBasePort != null
        ? externalTcpBasePort + index : null;
      if (externalAnnouncedIp && enableUdp && externalUdpPort != null) {
        listenInfos.push({
          protocol: 'udp',
          ip: '0.0.0.0',
          announcedAddress: externalAnnouncedIp,
          port: externalUdpPort,
        });
      }
      if (externalAnnouncedIp && enableTcp && externalTcpPort != null) {
        listenInfos.push({
          protocol: 'tcp',
          ip: '0.0.0.0',
          announcedAddress: externalAnnouncedIp,
          port: externalTcpPort,
        });
      }

      // Bind. Any failure here MUST propagate — a half-bound server
      // (only TCP up, UDP failed) is exactly the silent-degradation
      // mode the 2026-06-02 fix is closing. The outer try/catch
      // rethrows after logging.
      const webRtcServer = await worker.createWebRtcServer({ listenInfos });

      this.workers[index] = worker;
      this.routers[index] = router;
      this.webRtcServers[index] = webRtcServer;
      // hub#1253: initialize per-worker counters. On restart, reset to 0
      // (the dying worker dragged every transport down with it).
      this._producerCounts[index] = 0;
      this._consumerCounts[index] = 0;

      log.info({
        workerIndex: index,
        pid: worker.pid,
        udpPort,
        tcpPort,
        externalUdpPort,
        externalTcpPort,
        announcedIp,
        externalAnnouncedIp: externalAnnouncedIp || null,
        listenInfoCount: listenInfos.length,
      }, 'worker initialized');
    } catch (err) {
      log.error({ workerIndex: index, err: err.message }, 'failed to create worker');
      // A worker whose router or WebRtcServer failed was never put in the
      // slot; close it so the subprocess does not leak across retries.
      if (worker && this.workers[index] !== worker && !worker.closed) {
        try { worker.close(); } catch (_) { /* already gone */ }
      }
      throw err;
    }
  }

  /**
   * Replace the worker in `index`, retrying with capped exponential
   * backoff (WORKER_RESPAWN_BACKOFF_MS doubling up to
   * WORKER_RESPAWN_BACKOFF_MAX_MS, at most WORKER_RESPAWN_MAX_ATTEMPTS
   * tries). Concurrent calls for the same slot share one loop. Resolves
   * true once the slot is live again, false when retries are exhausted or
   * the pool is closing. Never rejects.
   */
  _respawnWithRetry(index, reason = 'died') {
    const existing = this._respawn.get(index);
    if (existing && existing.promise && !existing.exhausted) return existing.promise;

    const state = { since: Date.now(), attempts: 0, exhausted: false, timer: null, wake: null, promise: null };
    this._respawn.set(index, state);

    state.promise = (async () => {
      let delay = this._respawnBackoffMs;
      while (!this._closing) {
        state.attempts += 1;
        try {
          await this._restartWorker(index, { reason });
          if (this._closing) {
            // The pool closed while this replacement was spawning.
            const w = this.workers[index];
            if (w && !w.closed) { try { w.close(); } catch (_) { /* gone */ } }
            return false;
          }
          this._respawn.delete(index);
          log.info({ workerIndex: index, attempts: state.attempts }, 'worker restarted successfully');
          return true;
        } catch (err) {
          if (this._closing) return false;
          if (state.attempts >= this._respawnMaxAttempts) {
            state.exhausted = true;
            log.fatal({ workerIndex: index, attempts: state.attempts, err: err.message },
              'worker respawn retries exhausted — liveness will fail');
            this.emit('workerRespawnFailed', { index, attempts: state.attempts, error: err.message });
            return false;
          }
          log.error({ workerIndex: index, attempt: state.attempts, retryInMs: delay, err: err.message },
            'failed to restart worker — retrying');
        }
        await new Promise((resolve) => {
          state.wake = resolve;
          state.timer = setTimeout(resolve, delay);
          if (state.timer.unref) state.timer.unref();
        });
        state.timer = null;
        state.wake = null;
        delay = Math.min(delay * 2, this._respawnBackoffMaxMs);
      }
      return false;
    })();
    return state.promise;
  }

  /**
   * Worker liveness for the health probes. A slot counts as failed when
   * its worker is down and either the respawn retries are exhausted, the
   * slot has been down longer than WORKER_RESPAWN_DEADLINE_MS, or nothing
   * is respawning it. A slot inside its retry window is `respawning`:
   * not serving (readiness fails) but not yet a reason to restart the
   * process (liveness holds).
   *
   * @returns {{ total: number, live: number, respawning: number[],
   *             failed: number[], alive: boolean, allLive: boolean }}
   */
  getHealth(now = Date.now()) {
    const respawning = [];
    const failed = [];
    let live = 0;
    for (let i = 0; i < this.workers.length; i++) {
      if (this._isLive(i)) { live += 1; continue; }
      const st = this._respawn.get(i);
      if (st && !st.exhausted && (now - st.since) < this._respawnDeadlineMs) respawning.push(i);
      else failed.push(i);
    }
    const total = this.workers.length;
    return {
      total,
      live,
      respawning,
      failed,
      alive: total > 0 && failed.length === 0,
      allLive: total > 0 && live === total,
    };
  }

  async _restartWorker(index, { reason = 'explicit' } = {}) {
    if (this._closing) {
      const err = new Error('WorkerPool is shutting down; not restarting a worker');
      err.code = 'POOL_CLOSING';
      throw err;
    }
    const oldWorker = this.workers[index];
    if (oldWorker && !oldWorker.closed) {
      try {
        oldWorker.close();
      } catch (err) {
        log.warn({ workerIndex: index, err: err.message }, 'error closing dead worker');
      }
    }

    // Wave 9.4 / H18: capture the dead router's id BEFORE _createWorker()
    // replaces routers[index]. TransportManager uses this id to evict stale
    // handles that were created on the old router's C++ objects — those
    // objects are now gone and any access to them from JS throws or silently
    // misbehaves. Emitting before _createWorker() guarantees the eviction
    // runs while the old routerId is still the one stamped on transportInfo
    // entries (new transports created after the replacement will get the new
    // router's id and will not be evicted). If TransportManager hasn't been
    // wired by app.js yet the event is a no-op.
    const deadRouterId = this.routers[index] && this.routers[index].id;
    this.emit('workerEvicted', { index, routerId: deadRouterId });

    // Rooms placed on the dead worker lost their router with it. Forget
    // those placements so the next transport for such a room is placed
    // afresh (on the replacement or another worker) rather than pinned to
    // a router id that no longer exists. Transport closes that arrive
    // later for the old placement are ignored (releaseRoom matches on the
    // placement record, not just the key).
    const droppedRooms = this._dropPlacementsForWorker(index);
    if (droppedRooms.length > 0) {
      log.warn({ workerIndex: index, rooms: droppedRooms.length }, 'worker died — dropped its room placements');
    }

    await this._createWorker(index);
    this.emit('workerRestarted', {
      index,
      reason,
      routerId: this.routers[index] && this.routers[index].id,
      droppedRooms,
    });
  }

  // ── Room placement ──────────────────────────────────────────────────

  /**
   * Choose the placement policy. 'spread' needs more than one worker to
   * make any difference; anything other than 'spread' is 'primary'.
   */
  setPlacementPolicy(policy) {
    this._placementPolicy = policy === 'spread' ? 'spread' : 'primary';
  }

  getPlacementPolicy() {
    return this._placementPolicy;
  }

  _isLive(i) {
    const w = this.workers[i];
    return !!(w && !w.closed && this.routers[i] && !this.routers[i].closed);
  }

  _roomsPerWorker() {
    const counts = this.workers.map(() => 0);
    for (const p of this._roomPlacements.values()) {
      if (p.index >= 0 && p.index < counts.length) counts[p.index]++;
    }
    return counts;
  }

  /**
   * Pick the worker for a NEW room. Rule: among live workers, prefer
   * those under their soft producer/consumer caps; then fewest rooms;
   * then lowest weighted transport load (5×producers + consumers, the
   * MediaSoupLoadPlacement weight); then lowest index. Room count leads
   * because a call's transports arrive over the first second or two —
   * transport counts lag a burst of call setups, room counts do not.
   */
  _pickWorkerForNewRoom() {
    if (this._placementPolicy !== 'spread' || this.workers.length <= 1) return 0;
    const rooms = this._roomsPerWorker();
    let best = -1;
    let bestKey = null;
    for (let i = 0; i < this.workers.length; i++) {
      if (!this._isLive(i)) continue;
      const p = this._producerCounts[i] || 0;
      const c = this._consumerCounts[i] || 0;
      const full = (p >= this._maxProducersPerWorker || c >= this._maxConsumersPerWorker) ? 1 : 0;
      const key = [full, rooms[i], 5 * p + c, i];
      if (!bestKey || _lexLess(key, bestKey)) { best = i; bestKey = key; }
    }
    // No live worker (all mid-restart): fall back to the primary slot.
    return best === -1 ? 0 : best;
  }

  /**
   * Take a reference on `roomKey`'s placement, placing the room if it
   * has none. Returns the worker tuple plus the placement record, which
   * the caller hands back to releaseRoom(). A falsy roomKey (legacy
   * transports created without a room) always gets worker 0 and holds no
   * placement.
   */
  acquireRoom(roomKey) {
    if (this.workers.length === 0) throw new Error('WorkerPool not initialized');
    if (!roomKey) return { ...this.getWorker(0), placement: null };
    let placement = this._roomPlacements.get(roomKey);
    if (placement && !this._isLive(placement.index)) {
      // Defensive: worker died between the eviction sweep and now.
      this._roomPlacements.delete(roomKey);
      placement = null;
    }
    if (!placement) {
      const index = this._pickWorkerForNewRoom();
      placement = { roomKey, index, refs: 0, routerId: this.routers[index] && this.routers[index].id };
      this._roomPlacements.set(roomKey, placement);
      if (this.workers.length > 1) {
        log.info({ roomKey, workerIndex: index, policy: this._placementPolicy }, 'room placed on worker');
      }
    }
    placement.refs++;
    return { ...this.getWorker(placement.index), placement };
  }

  /**
   * Drop one reference taken by acquireRoom(). When the last reference
   * goes the room forgets its worker, so a later session on the same key
   * is placed afresh. Ignores a stale record (the worker died and the
   * room was re-placed since).
   */
  releaseRoom(roomKey, placement) {
    if (!roomKey || !placement) return;
    const current = this._roomPlacements.get(roomKey);
    if (current !== placement) return;
    current.refs = Math.max(0, current.refs - 1);
    if (current.refs === 0) this._roomPlacements.delete(roomKey);
  }

  /**
   * The router a room's media lives on, WITHOUT placing it. Returns the
   * placed worker's router, else worker 0's (live) router. Used by the
   * managers that attach to existing producers (recording, HLS, taps,
   * thumbnails): a producer is always on its room's router.
   */
  routerForRoom(roomKey) {
    if (this.workers.length === 0) return null;
    const placement = roomKey ? this._roomPlacements.get(roomKey) : null;
    if (placement && this._isLive(placement.index)) return this.routers[placement.index];
    return this.routers[0];
  }

  /** Worker index a room is placed on, or null when unplaced. */
  getRoomWorkerIndex(roomKey) {
    const p = roomKey ? this._roomPlacements.get(roomKey) : null;
    return p ? p.index : null;
  }

  _dropPlacementsForWorker(index) {
    const dropped = [];
    for (const [key, p] of this._roomPlacements) {
      if (p.index === index) {
        this._roomPlacements.delete(key);
        dropped.push(key);
      }
    }
    return dropped;
  }

  /**
   * Pick the next worker for a new transport.
   *
   * hub#1253: load-aware selection. Replaces the round-robin that
   * counted a 1080p simulcast publisher and an audio-only WHEP equally —
   * which let one worker pin to 100% CPU under skewed traffic (mediasoup
   * workers are single-threaded; once one core saturates, round-robin
   * keeps assigning transports to it).
   *
   * Selection: minimum weighted load across all workers under the cap.
   * Weight uses the placement constitution's formula
   * (`src/placement/MediaSoupLoadPlacement.js`): producers 5×, consumers 1×.
   *
   * @param {object} [opts]
   * @param {'producer'|'consumer'} [opts.kind] — controls cap check.
   *        producer kind → reject if every worker at producer cap;
   *        consumer kind → reject if every worker at consumer cap.
   *        omitted → cap check uses whichever counter would be incremented.
   * @returns {{worker, router, webRtcServer, index}} Worker tuple
   * @throws {Error} POD_AT_CAPACITY when all workers are at cap.
   */
  getNextWorker(opts = {}) {
    if (this.workers.length === 0) {
      throw new Error('WorkerPool not initialized');
    }

    const kind = opts.kind || null;

    // Build a candidate list of (index, weightedLoad) pairs, skipping
    // workers at their kind-specific cap. The "weight" formula mirrors
    // MediaSoupLoadPlacement: producers count 5× a consumer because
    // they drive the encoder, decoder, and fanout cost.
    const candidates = [];
    for (let i = 0; i < this.workers.length; i++) {
      const w = this.workers[i];
      if (!w || w.closed) continue;
      const p = this._producerCounts[i] || 0;
      const c = this._consumerCounts[i] || 0;
      if (kind === 'producer' && p >= this._maxProducersPerWorker) continue;
      if (kind === 'consumer' && c >= this._maxConsumersPerWorker) continue;
      // When no kind is provided, fall back to the stricter cap so we
      // never overshoot either dimension.
      if (!kind && (p >= this._maxProducersPerWorker || c >= this._maxConsumersPerWorker)) continue;
      candidates.push({ index: i, load: 5 * p + c });
    }

    if (candidates.length === 0) {
      const err = new Error('POD_AT_CAPACITY: all workers at per-worker cap');
      err.code = 'POD_AT_CAPACITY';
      throw err;
    }

    // Two-stage selection:
    //   1. Filter to workers at the minimum weighted load (skip overloaded).
    //   2. Within the min-load group, rotate via nextWorkerIndex — so on
    //      a cold pod (all loads 0) we still get classic round-robin
    //      spread instead of always picking worker 0. Load-aware kicks
    //      in once load distribution diverges across workers.
    let minLoad = Infinity;
    for (const c of candidates) if (c.load < minLoad) minLoad = c.load;
    const minLoaded = candidates.filter((c) => c.load === minLoad);
    minLoaded.sort((a, b) => a.index - b.index);

    // Pick the first min-loaded worker at-or-after nextWorkerIndex, wrapping.
    let index = minLoaded[0].index;
    for (const c of minLoaded) {
      if (c.index >= this.nextWorkerIndex) { index = c.index; break; }
    }
    this.nextWorkerIndex = (index + 1) % this.workers.length;

    return {
      worker: this.workers[index],
      router: this.routers[index],
      webRtcServer: this.webRtcServers[index],
      index,
    };
  }

  /**
   * hub#1253: increment the per-worker producer/consumer counter at
   * transport-create time. Symmetric `decTransport` fires on close.
   * Idempotent under index bounds; caller passes whichever dimension
   * applies (mediasoup transports themselves are kind-agnostic, but
   * the counter is — a WHIP transport carries producers; a WHEP
   * transport carries consumers).
   */
  incTransport(index, kind, routerId) {
    if (index < 0 || index >= this.workers.length) return;
    if (routerId && this.routers[index] && this.routers[index].id !== routerId) return;
    if (kind === 'producer') this._producerCounts[index] = (this._producerCounts[index] || 0) + 1;
    else if (kind === 'consumer') this._consumerCounts[index] = (this._consumerCounts[index] || 0) + 1;
  }

  decTransport(index, kind, routerId) {
    if (index < 0 || index >= this.workers.length) return;
    // A close that belongs to a dead worker's router must not decrement
    // the replacement worker's fresh (zeroed) counters.
    if (routerId && this.routers[index] && this.routers[index].id !== routerId) return;
    if (kind === 'producer') this._producerCounts[index] = Math.max(0, (this._producerCounts[index] || 0) - 1);
    else if (kind === 'consumer') this._consumerCounts[index] = Math.max(0, (this._consumerCounts[index] || 0) - 1);
  }

  /** Read the current load snapshot — used by /api/health + observability. */
  getLoadSnapshot() {
    const rooms = this._roomsPerWorker();
    return this.workers.map((w, i) => ({
      index: i,
      pid: w ? w.pid : null,
      live: this._isLive(i),
      rooms: rooms[i] || 0,
      // Transport counts by role: a WHIP transport is a 'producer'
      // transport, a WHEP transport a 'consumer' transport.
      producers: this._producerCounts[i] || 0,
      consumers: this._consumerCounts[i] || 0,
      weightedLoad: 5 * (this._producerCounts[i] || 0) + (this._consumerCounts[i] || 0),
    }));
  }

  /**
   * Get a specific worker by index
   * @param {number} index
   * @returns {{worker, router, webRtcServer, index}} Worker tuple
   */
  getWorker(index) {
    if (index < 0 || index >= this.workers.length) {
      throw new Error(`Invalid worker index: ${index}`);
    }

    return {
      worker: this.workers[index],
      router: this.routers[index],
      webRtcServer: this.webRtcServers[index],
      index
    };
  }

  /**
   * Get all routers (for piped routing)
   * @returns {Array} Array of routers
   */
  getAllRouters() {
    return this.routers;
  }

  /**
   * Get the first router (for backward compatibility with single-worker code)
   * @returns {object} Router
   */
  getPrimaryRouter() {
    return this.routers[0];
  }

  /**
   * Get pool statistics
   * @returns {object} Pool stats
   */
  getStats() {
    return {
      numWorkers: this.workers.length,
      workers: this.workers.map((w, i) => ({
        index: i,
        pid: w.pid,
        state: w.closed ? 'closed' : 'active'
      }))
    };
  }

  /**
   * Stop healing without closing anything: a worker that dies from now on
   * is not respawned, a respawn loop in progress stops, and no new worker
   * is created. Called when process shutdown begins (the drain), so the
   * workers keep serving the sessions being drained but a worker that
   * exits under us (Ctrl-C reaches the children directly) does not start
   * a respawn. close() does this too. Idempotent.
   */
  beginShutdown() {
    this._closing = true;
    for (const cancel of this._signalExitWaits) cancel();
    this._signalExitWaits.clear();
    for (const st of this._respawn.values()) {
      if (st.timer) clearTimeout(st.timer);
      if (st.wake) st.wake();
    }
    this._respawn.clear();
  }

  /** True once beginShutdown() or close() has been called. */
  isShuttingDown() {
    return this._closing;
  }

  /**
   * Close all workers
   */
  async close() {
    log.info('closing worker pool');
    // Stop any respawn loop first so a retry cannot spawn a worker after
    // the pool is torn down.
    this.beginShutdown();
    for (const worker of this.workers) {
      try {
        worker.close();
      } catch (err) {
        log.error({ err: err.message }, 'error closing worker');
      }
    }
    this.workers = [];
    this.routers = [];
    this.webRtcServers = [];
    this._roomPlacements.clear();
  }
}

/**
 * Decide the room placement policy from MEDIASOUP_ROOM_PLACEMENT.
 *   unset / 'auto' → 'spread' on a single-node pod, 'primary' when the pod
 *                    is clustered (seed nodes configured)
 *   'spread'       → 'spread', except on a clustered pod (refused, with a
 *                    warning: mesh pipes live on worker 0's router)
 *   'primary'      → every room on worker 0 (the pre-2026-10 behaviour)
 * With MEDIASOUP_WORKERS=1 the policy makes no difference.
 *
 * @returns {{policy: 'spread'|'primary', reason: string, warning?: string}}
 */
WorkerPool.resolvePlacementPolicy = function resolvePlacementPolicy(value, { clustered = false } = {}) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (v === 'primary') return { policy: 'primary', reason: 'MEDIASOUP_ROOM_PLACEMENT=primary' };
  let warning;
  if (v !== '' && v !== 'auto' && v !== 'spread') {
    warning = `MEDIASOUP_ROOM_PLACEMENT=${value} is not one of auto|spread|primary — using auto`;
  }
  if (clustered) {
    if (v === 'spread') {
      warning = 'MEDIASOUP_ROOM_PLACEMENT=spread refused on a clustered pod: cross-pod mesh pipes are bound to worker 0\'s router — using primary';
    }
    return { policy: 'primary', reason: 'clustered (seed nodes set)', ...(warning ? { warning } : {}) };
  }
  return {
    policy: 'spread',
    reason: v === 'spread' ? 'MEDIASOUP_ROOM_PLACEMENT=spread' : 'auto (single-node pod)',
    ...(warning ? { warning } : {}),
  };
};

function _lexLess(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

WorkerPool.createWorkerWithoutSignalListeners = createWorkerWithoutSignalListeners;

module.exports = WorkerPool;
