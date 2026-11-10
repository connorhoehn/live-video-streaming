/**
 * Router Manager - tracks the node's mediasoup routers and per-worker load.
 *
 * Live surface: `addRouter` (primary router at boot and after a worker
 * restart), `setClusterAdapter`, and the `workers` / `routers` /
 * `workerLoadMap` fields read by the health and stats endpoints.
 */

const EventEmitter = require('events');

class RouterManager extends EventEmitter {
  constructor(workers = [], config = {}) {
    super();
    this.workers = workers;
    this.routers = new Map();
    this.routerWorkerMap = new Map(); // routerId -> worker mapping
    this.workerLoadMap = new Map(); // workerId -> load info

    // Optional cluster adapter for distributed coordination (set via setClusterAdapter)
    this._clusterAdapter = config.clusterAdapter || null;

    this.nodeId = config.nodeId || process.env.NODE_ID || 'sfu1';
    this.config = { ...config };

    // Initialize worker load tracking
    this.initializeWorkerTracking();
  }

  /**
   * Initialize worker load tracking
   */
  initializeWorkerTracking() {
    for (const worker of this.workers) {
      this.workerLoadMap.set(worker.pid, {
        worker,
        routerCount: 0,
        transportCount: 0,
        producerCount: 0,
        consumerCount: 0,
        lastUpdated: new Date()
      });
    }
  }

  /**
   * Set the cluster adapter for distributed coordination.
   * Called during app initialization after the ClusterAdapter is created.
   */
  setClusterAdapter(clusterAdapter) {
    this._clusterAdapter = clusterAdapter;
  }

  /**
   * Add a router to the manager
   */
  async addRouter(router, options = {}) {
    const routerId = router.id;
    const routerInfo = {
      router,
      workerId: options.workerId || null,
      isDefault: options.isDefault || false,
      load: 0,
      createdAt: new Date()
    };

    this.routers.set(routerId, routerInfo);

    if (options.workerId) {
      this.routerWorkerMap.set(routerId, options.workerId);
    }

    console.log(`🔧 Router ${routerId} added to RouterManager (default: ${options.isDefault})`);
    return routerId;
  }
}

module.exports = RouterManager;
