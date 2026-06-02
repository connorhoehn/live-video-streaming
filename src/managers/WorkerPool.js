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
const log = require('../log').child({ subsystem: 'worker-pool' });

class WorkerPool {
  constructor() {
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
   * Initialize N workers (one per CPU core)
   * @param {object} config - Worker and router configuration
   * @param {string} announcedIp - Public IP for WebRTC
   * @param {number} baseRtcPort - Base port for WebRtcServers (40001 for TCP, 40000 for UDP)
   * @param {boolean} enableUdp - Whether to enable UDP
   */
  async initialize({ workerConfig, routerConfig, announcedIp, baseRtcPort = 40001, enableUdp = true }) {
    const numWorkers = parseInt(process.env.MEDIASOUP_WORKERS) || os.cpus().length;
    log.info({ numWorkers, baseRtcPort }, 'initializing worker pool');

    this._config = { workerConfig, routerConfig, announcedIp, baseRtcPort, enableUdp };

    for (let i = 0; i < numWorkers; i++) {
      await this._createWorker(i);
    }

    log.info({ numWorkers: this.workers.length }, 'worker pool initialized');
  }

  async _createWorker(index) {
    const { workerConfig, routerConfig, announcedIp, baseRtcPort, enableUdp } = this._config;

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

      // Create WebRtcServer with unique port per worker
      const tcpPort = baseRtcPort + index;
      let udpPort = null;
      const listenInfos = [
        { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: announcedIp, port: tcpPort }
      ];

      if (enableUdp) {
        udpPort = (baseRtcPort - 1) + index; // e.g. 40000, 40001, 40002...
        listenInfos.unshift({ protocol: 'udp', ip: '0.0.0.0', announcedAddress: announcedIp, port: udpPort });
      }

      const webRtcServer = await worker.createWebRtcServer({ listenInfos });

      this.workers[index] = worker;
      this.routers[index] = router;
      this.webRtcServers[index] = webRtcServer;
      // hub#1253: initialize per-worker counters. On restart, reset to 0
      // (the dying worker dragged every transport down with it).
      this._producerCounts[index] = 0;
      this._consumerCounts[index] = 0;

      log.info({ workerIndex: index, pid: worker.pid, tcpPort, udpPort }, 'worker initialized');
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
