const { makeHttpRequest } = require('../utils/http');

class MetricsManager {
  /**
   * @param {string} nodeId
   * @param {import('distributed-core').MetricsRegistry} [dcMetrics] - Optional distributed-core MetricsRegistry
   */
  constructor(nodeId, dcMetrics) {
    this.nodeId = nodeId;
    this._dcMetrics = dcMetrics || null;
    this.thresholds = {
      scaleUpLoad: 75,
      scaleDownLoad: 20,
      criticalLoad: 90,
      maxConnections: 100,
    };
    this.listeners = new Map();
    this.lastAlertState = null;
    this.scalingCooldown = 60000;
    this.lastScalingEvent = 0;
    this.webhooks = [];
    this._clusterSize = 1; // updated by startMetricsPublishing; suppresses scale-down on solo node
    this.metrics = {
      nodeStats: {
        load: 0,
        rooms: 0,
        participants: 0,
        uptime: 0,
        lastUpdated: Date.now()
      },
      transportStats: {
        webRtcTransports: 0,
        pipeTransports: 0,
        producers: 0,
        consumers: 0
      },
      routerStats: {
        workers: 0,
        routers: 0,
        workerLoad: []
      },
      meshData: {
        nodeInfo: {
          id: nodeId,
          startTime: new Date(),
          capabilities: null
        },
        connections: new Map(),
        crossNodeStreams: new Map(),
        nodeMetrics: {
          totalConnections: 0,
          activeStreams: 0,
          throughputBytesIn: 0,
          throughputBytesOut: 0,
          lastUpdated: new Date()
        },
        discoveredNodes: new Map()
      }
    };
  }

  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(callback);
  }

  emit(event, data) {
    const callbacks = this.listeners.get(event);
    if (callbacks) {
      for (const cb of callbacks) {
        try {
          cb(data);
        } catch (err) {
          console.error(`[METRICS] Error in listener for '${event}':`, err.message);
        }
      }
    }
    // Fire webhooks for scaling/alert events
    for (const url of this.webhooks) {
      makeHttpRequest(url, {
        method: 'POST',
        body: { event, ...data },
      }).catch(() => {});
    }
  }

  checkThresholds(load) {
    let currentState;
    if (load >= this.thresholds.criticalLoad) {
      currentState = 'critical';
    } else if (load >= this.thresholds.scaleUpLoad) {
      currentState = 'scale-up';
    } else if (load <= this.thresholds.scaleDownLoad) {
      currentState = 'scale-down';
    } else {
      currentState = 'normal';
    }

    if (currentState === this.lastAlertState) {
      return;
    }

    const now = Date.now();
    const timestamp = now;

    if (currentState === 'critical') {
      this.lastAlertState = currentState;
      console.log(`[METRICS] Critical load on ${this.nodeId}: ${load}%`);
      this.emit('critical-load', {
        nodeId: this.nodeId,
        load,
        threshold: this.thresholds.criticalLoad,
        timestamp,
      });
    } else if (currentState === 'scale-up') {
      if (now - this.lastScalingEvent < this.scalingCooldown) {
        return;
      }
      this.lastAlertState = currentState;
      this.lastScalingEvent = now;
      console.log(`[METRICS] Scale-up triggered on ${this.nodeId}: ${load}%`);
      this.emit('scale-up', {
        nodeId: this.nodeId,
        load,
        threshold: this.thresholds.scaleUpLoad,
        timestamp,
      });
    } else if (currentState === 'scale-down') {
      // Never suggest scale-down when this is the only node in the cluster.
      if (this._clusterSize <= 1) {
        this.lastAlertState = currentState;
        return;
      }
      if (now - this.lastScalingEvent < this.scalingCooldown) {
        return;
      }
      this.lastAlertState = currentState;
      this.lastScalingEvent = now;
      console.log(`[METRICS] Scale-down triggered on ${this.nodeId}: ${load}%`);
      this.emit('scale-down', {
        nodeId: this.nodeId,
        load,
        threshold: this.thresholds.scaleDownLoad,
        timestamp,
      });
    } else {
      this.lastAlertState = currentState;
      console.log(`[METRICS] Load normal on ${this.nodeId}: ${load}%`);
      this.emit('load-normal', {
        nodeId: this.nodeId,
        load,
        timestamp,
      });
    }
  }

  setThresholds(newThresholds) {
    this.thresholds = { ...this.thresholds, ...newThresholds };
  }

  registerWebhook(url) {
    this.webhooks.push(url);
  }

  setCapabilities(capabilities) {
    this.metrics.meshData.nodeInfo.capabilities = capabilities;
  }

  updateNodeStats(stats) {
    this.metrics.nodeStats = {
      ...this.metrics.nodeStats,
      ...stats,
      lastUpdated: Date.now()
    };
  }

  updateTransportStats(stats) {
    this.metrics.transportStats = {
      ...this.metrics.transportStats,
      ...stats
    };
  }

  updateRouterStats(stats) {
    this.metrics.routerStats = {
      ...this.metrics.routerStats,
      ...stats
    };
  }

  updateMeshMetrics(peers, streams, transports, producers, consumers) {
    this.metrics.meshData.nodeMetrics = {
      totalConnections: peers.size,
      activeStreams: streams.size,
      activeProducers: producers.size,
      activeConsumers: consumers.size,
      transports: transports.size,
      lastUpdated: new Date(),
      uptime: Math.floor((Date.now() - this.metrics.meshData.nodeInfo.startTime.getTime()) / 1000)
    };
  }

  trackPeerConnection(socketId, clientIp, action = 'connect') {
    const connectionInfo = {
      socketId,
      clientIp,
      action,
      timestamp: new Date(),
      nodeId: this.nodeId,
      transports: [],
      producers: [],
      consumers: [],
      streams: []
    };

    if (action === 'connect') {
      this.metrics.meshData.connections.set(socketId, connectionInfo);
    } else if (action === 'disconnect') {
      this.metrics.meshData.connections.delete(socketId);
    }
  }

  trackStreamActivity(streamId, action, details = {}) {
    const activity = {
      streamId,
      action: action, // 'create', 'produce', 'consume', 'close'
      nodeId: this.nodeId,
      timestamp: new Date(),
      details
    };

    console.log(`🌐 [MESH ACTIVITY] ${action.toUpperCase()} on ${this.nodeId}:`, activity);

    // Update cross-node stream tracking if needed
    if (action === 'create' || action === 'produce') {
      if (!this.metrics.meshData.crossNodeStreams.has(streamId)) {
        this.metrics.meshData.crossNodeStreams.set(streamId, {
          id: streamId,
          originNode: this.nodeId,
          producerNodes: new Set([this.nodeId]),
          consumerNodes: new Set(),
          createdAt: new Date(),
          lastActivity: new Date()
        });
      }
    }
  }

  calculateLoad(transports, producers, consumers, participants) {
    return Math.min(100, 
      (transports * 2) + 
      (producers * 5) +
      (consumers * 1) +
      (participants * 2)
    );
  }

  getStats() {
    const currentLoad = this.calculateLoad(
      this.metrics.transportStats.webRtcTransports,
      this.metrics.transportStats.producers,
      this.metrics.transportStats.consumers,
      this.metrics.nodeStats.participants
    );

    return {
      nodeId: this.nodeId,
      uptime: Math.floor((Date.now() - this.metrics.meshData.nodeInfo.startTime.getTime()) / 1000),
      rooms: this.metrics.nodeStats,
      transports: this.metrics.transportStats,
      routers: this.metrics.routerStats,
      load: currentLoad,
      lastUpdated: new Date()
    };
  }

  getMeshData() {
    return this.metrics.meshData;
  }

  getNodeStats() {
    return this.metrics.nodeStats;
  }

  // SFU node tracking (from signaling server)
  addSfuNode(nodeId, nodeInfo) {
    this.metrics.meshData.discoveredNodes.set(nodeId, {
      ...nodeInfo,
      lastHeartbeat: Date.now(),
      connections: 0,
      status: 'active'
    });
    console.log(`✅ [METRICS] SFU Node registered: ${nodeId} on port ${nodeInfo.port}`);
  }

  removeSfuNode(nodeId) {
    const node = this.metrics.meshData.discoveredNodes.get(nodeId);
    if (node) {
      this.metrics.meshData.discoveredNodes.delete(nodeId);
      console.log(`❌ [METRICS] SFU Node removed: ${nodeId}`);
      return node;
    }
    return null;
  }

  getSfuNode(nodeId) {
    return this.metrics.meshData.discoveredNodes.get(nodeId);
  }

  getAllSfuNodes() {
    return Array.from(this.metrics.meshData.discoveredNodes.entries());
  }

  // Select best SFU node for load balancing
  selectBestSfuNode(excludeNodes = []) {
    let bestNode = null;
    let minLoad = Infinity;
    
    for (const [nodeId, node] of this.metrics.meshData.discoveredNodes.entries()) {
      if (excludeNodes.includes(nodeId) || node.status !== 'active') {
        continue;
      }
      
      const load = node.connections || 0;
      if (load < minLoad) {
        minLoad = load;
        bestNode = { nodeId, ...node };
      }
    }
    
    return bestNode;
  }

  // Update SFU node connection count
  updateSfuNodeConnections(nodeId, connectionCount) {
    const node = this.metrics.meshData.discoveredNodes.get(nodeId);
    if (node) {
      node.connections = connectionCount;
      node.lastHeartbeat = Date.now();
    }
  }

  // Enhanced router and worker tracking
  addRouter(routerId, routerInfo) {
    this.metrics.routerStats.routers++;
    console.log(`🔄 [METRICS] Router added: ${routerId}`);
  }

  removeRouter(routerId) {
    this.metrics.routerStats.routers = Math.max(0, this.metrics.routerStats.routers - 1);
    console.log(`🔄 [METRICS] Router removed: ${routerId}`);
  }

  addWorker(workerInfo) {
    this.metrics.routerStats.workers++;
    this.metrics.routerStats.workerLoad.push({
      pid: workerInfo.pid,
      load: 0,
      timestamp: Date.now()
    });
    console.log(`👷 [METRICS] Worker added: ${workerInfo.pid}`);
  }

  removeWorker(workerPid) {
    this.metrics.routerStats.workers = Math.max(0, this.metrics.routerStats.workers - 1);
    this.metrics.routerStats.workerLoad = this.metrics.routerStats.workerLoad.filter(w => w.pid !== workerPid);
    console.log(`👷 [METRICS] Worker removed: ${workerPid}`);
  }

  // Transport tracking
  addTransport(transportType) {
    if (transportType === 'webrtc') {
      this.metrics.transportStats.webRtcTransports++;
    } else if (transportType === 'pipe') {
      this.metrics.transportStats.pipeTransports++;
    }
  }

  removeTransport(transportType) {
    if (transportType === 'webrtc') {
      this.metrics.transportStats.webRtcTransports = Math.max(0, this.metrics.transportStats.webRtcTransports - 1);
    } else if (transportType === 'pipe') {
      this.metrics.transportStats.pipeTransports = Math.max(0, this.metrics.transportStats.pipeTransports - 1);
    }
  }

  // Producer/Consumer tracking
  addProducer() {
    this.metrics.transportStats.producers++;
  }

  removeProducer() {
    this.metrics.transportStats.producers = Math.max(0, this.metrics.transportStats.producers - 1);
  }

  addConsumer() {
    this.metrics.transportStats.consumers++;
  }

  removeConsumer() {
    this.metrics.transportStats.consumers = Math.max(0, this.metrics.transportStats.consumers - 1);
  }

  // Get all metrics
  getMetrics() {
    // Update uptime
    this.metrics.nodeStats.uptime = Date.now() - this.metrics.meshData.nodeInfo.startTime.getTime();
    this.metrics.nodeStats.lastUpdated = Date.now();

    const currentLoad = this.calculateLoad(
      this.metrics.transportStats.webRtcTransports,
      this.metrics.transportStats.producers,
      this.metrics.transportStats.consumers,
      this.metrics.nodeStats.participants
    );
    this.metrics.nodeStats.load = currentLoad;
    this.checkThresholds(currentLoad);

    // Bridge to distributed-core MetricsRegistry if available
    if (this._dcMetrics) {
      const labels = { nodeId: this.nodeId };
      this._dcMetrics.gauge('sfu.transports.webrtc', labels).set(this.metrics.transportStats.webRtcTransports);
      this._dcMetrics.gauge('sfu.transports.pipe', labels).set(this.metrics.transportStats.pipeTransports);
      this._dcMetrics.gauge('sfu.producers', labels).set(this.metrics.transportStats.producers);
      this._dcMetrics.gauge('sfu.consumers', labels).set(this.metrics.transportStats.consumers);
      this._dcMetrics.gauge('sfu.participants', labels).set(this.metrics.nodeStats.participants);
      this._dcMetrics.gauge('sfu.rooms', labels).set(this.metrics.nodeStats.rooms);
      this._dcMetrics.gauge('sfu.node.load', labels).set(currentLoad);
      this._dcMetrics.gauge('sfu.routers', labels).set(this.metrics.routerStats.routers);
      this._dcMetrics.gauge('sfu.workers', labels).set(this.metrics.routerStats.workers);
    }

    return this.metrics;
  }
}

module.exports = MetricsManager;
