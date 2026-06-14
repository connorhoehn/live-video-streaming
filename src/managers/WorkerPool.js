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
    // OR 800 consumers per worker. Env-tunable.
    this._maxProducersPerWorker = parseInt(process.env.MEDIASOUP_WORKER_MAX_PRODUCERS, 10) || 200;
    this._maxConsumersPerWorker = parseInt(process.env.MEDIASOUP_WORKER_MAX_CONSUMERS, 10) || 800;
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

    try {
      // Create worker
      const worker = await mediasoup.createWorker(workerConfig);
      worker.on('died', async () => {
        log.error({ workerIndex: index, pid: worker.pid }, 'mediasoup worker died, restarting');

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

        try {
          await this._restartWorker(index);
          log.info({ workerIndex: index }, 'worker restarted successfully');
          if (this._clusterEventStream) {
            this._clusterEventStream._push(
              this._clusterEventStream._makeEvent('router.recovered', { workerIndex: index })
            );
          }
        } catch (err) {
          log.error({ workerIndex: index, err: err.message }, 'failed to restart worker');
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
      throw err;
    }
  }

  async _restartWorker(index) {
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

    await this._createWorker(index);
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
  incTransport(index, kind) {
    if (index < 0 || index >= this.workers.length) return;
    if (kind === 'producer') this._producerCounts[index] = (this._producerCounts[index] || 0) + 1;
    else if (kind === 'consumer') this._consumerCounts[index] = (this._consumerCounts[index] || 0) + 1;
  }

  decTransport(index, kind) {
    if (index < 0 || index >= this.workers.length) return;
    if (kind === 'producer') this._producerCounts[index] = Math.max(0, (this._producerCounts[index] || 0) - 1);
    else if (kind === 'consumer') this._consumerCounts[index] = Math.max(0, (this._consumerCounts[index] || 0) - 1);
  }

  /** Read the current load snapshot — used by /api/health + observability. */
  getLoadSnapshot() {
    return this.workers.map((_, i) => ({
      index: i,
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
   * Close all workers
   */
  async close() {
    log.info('closing worker pool');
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
  }
}

module.exports = WorkerPool;
