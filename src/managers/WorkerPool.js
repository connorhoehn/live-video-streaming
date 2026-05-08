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
   * Get the next worker using round-robin allocation
   * @returns {{worker, router, webRtcServer, index}} Worker tuple
   */
  getNextWorker() {
    if (this.workers.length === 0) {
      throw new Error('WorkerPool not initialized');
    }

    const index = this.nextWorkerIndex;
    this.nextWorkerIndex = (this.nextWorkerIndex + 1) % this.workers.length;

    return {
      worker: this.workers[index],
      router: this.routers[index],
      webRtcServer: this.webRtcServers[index],
      index
    };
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
