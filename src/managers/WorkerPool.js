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

    for (let i = 0; i < numWorkers; i++) {
      try {
        // Create worker
        const worker = await mediasoup.createWorker(workerConfig);
        worker.on('died', () => {
          log.error({ workerIndex: i, pid: worker.pid }, 'mediasoup worker died');
          // TODO: implement worker restart logic
        });

        // Create router
        const router = await worker.createRouter({ mediaCodecs: routerConfig.mediaCodecs });

        // Create WebRtcServer with unique port per worker
        const tcpPort = baseRtcPort + i;
        const listenInfos = [
          { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: announcedIp, port: tcpPort }
        ];

        if (enableUdp) {
          const udpPort = (baseRtcPort - 1) + i; // e.g. 40000, 40001, 40002...
          listenInfos.unshift({ protocol: 'udp', ip: '0.0.0.0', announcedAddress: announcedIp, port: udpPort });
        }

        const webRtcServer = await worker.createWebRtcServer({ listenInfos });

        this.workers.push(worker);
        this.routers.push(router);
        this.webRtcServers.push(webRtcServer);

        log.info({ workerIndex: i, pid: worker.pid, tcpPort, udpPort: enableUdp ? udpPort : null }, 'worker initialized');
      } catch (err) {
        log.error({ workerIndex: i, err: err.message }, 'failed to initialize worker');
        throw err;
      }
    }

    log.info({ numWorkers: this.workers.length }, 'worker pool initialized');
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
