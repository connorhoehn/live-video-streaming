/**
 * ClusterAdapter — thin wrapper around distributed-core's Cluster facade,
 * configured for the MediaSoup SFU cluster use case.
 *
 * Replaces ClusterCoordinator (SPOF), CoordinatorClient, and MeshCoordinator
 * with peer-to-peer membership, failure detection, and resource ownership.
 */
const {
  Cluster,
  MetricsRegistry,
  FailureDetectorBridge,
} = require('distributed-core');
const log = require('../log').child({ subsystem: 'cluster-adapter' });

const MediaSoupLoadPlacement = require('../placement/MediaSoupLoadPlacement');

class ClusterAdapter {
  /**
   * @param {string} nodeId
   * @param {object} config
   * @param {string} config.redisUrl - Redis connection URL for PubSub
   * @param {number} config.clusterPort - TCP port for gossip transport
   * @param {string[]} config.seedNodes - Peer addresses for cluster discovery (e.g. ['localhost:4101'])
   * @param {object} [config.failureDetection] - Override failure detection timing
   * @param {number} [config.failureDetection.heartbeatMs=1000]
   * @param {number} [config.failureDetection.deadTimeoutMs=6000]
   * @param {string} [config.registryType='crdt'] - Entity registry type
   */
  constructor(nodeId, config = {}) {
    this.nodeId = nodeId;
    this.config = config;

    this.placement = new MediaSoupLoadPlacement();
    this.metricsRegistry = new MetricsRegistry(nodeId);

    this._cluster = null;
    this._bridge = null;
    this._loadPublishSub = null;
    this._started = false;
  }

  /**
   * Create peerLoadProvider callback for distributed-core RebalancePolicy.
   * Returns a snapshot of all known nodes' loads from the placement strategy's
   * cached pubsub data. TD-20 (hub#260).
   */
  _createPeerLoadProvider() {
    return async () => {
      const loads = new Map();
      // The placement strategy tracks all published loads via pubsub.
      // Iterate its internal _nodeLoads Map and extract current values.
      for (const [nodeId, entry] of this.placement._nodeLoads.entries()) {
        // Only include non-stale entries (same 30s threshold as placement's getNodeLoad)
        if (Date.now() - entry.updatedAt <= 30000) {
          loads.set(nodeId, entry.load);
        }
      }

      if (loads.size > 0) {
        log.debug({ nodeCount: loads.size }, 'peerLoadProvider: returned cluster-wide load snapshot');
      }

      return loads;
    };
  }

  async initialize() {
    if (this._started) return;

    const {
      redisUrl = 'redis://localhost:6377',
      clusterPort = 4100,
      seedNodes = [],
      failureDetection = {},
      registryType = 'crdt',
    } = this.config;

    this._cluster = await Cluster.create({
      nodeId: this.nodeId,
      topic: 'sfu-cluster',
      pubsub: { type: 'redis', url: redisUrl },
      transport: {
        type: 'tcp',
        port: clusterPort,
        seedNodes,
      },
      registry: { type: registryType },
      placement: this.placement,
      failureDetection: {
        heartbeatMs: failureDetection.heartbeatMs || 1000,
        deadTimeoutMs: failureDetection.deadTimeoutMs || 6000,
      },
      autoReclaim: { jitterMs: 500 },
      metrics: this.metricsRegistry,
      peerLoadProvider: this._createPeerLoadProvider(),
    });

    await this._cluster.start();

    // Wire FailureDetectorBridge — on node failure, automatically orphan
    // resources owned by the dead node so AutoReclaimPolicy can reclaim them.
    this._bridge = new FailureDetectorBridge(
      this._cluster.failureDetector,
      { router: this._cluster.router },
      { handleSuspected: false }
    );
    await this._bridge.start();

    // Subscribe to cross-node load broadcasts so the placement strategy
    // can make informed decisions.
    this._cluster.pubsub.subscribe('sfu:metrics', (topic, payload) => {
      if (payload && payload.nodeId && typeof payload.load === 'number') {
        this.placement.updateNodeLoad(payload.nodeId, payload.load);
      }
    });

    // Phase 3: Listen for room reclaim events (hub#811). When a node dies and
    // AutoReclaimPolicy re-claims its orphaned rooms on this node, fire the
    // onRoomReclaimed callback so the app layer can re-create the room shell.
    // Structured logging for observability.
    this._cluster.router.on('resource:claimed', (handle) => {
      const resourceId = handle.resourceId || handle.entityId;
      if (resourceId && resourceId.startsWith('rooms:')) {
        const roomId = resourceId.replace('rooms:', '');
        const prevOwner = handle.metadata?.prevOwner || 'unknown';
        log.info({
          event: 'room.reclaimed',
          nodeId: this.nodeId,
          roomId,
          prevOwner,
          metadata: handle.metadata
        }, 'room auto-reclaimed after node failure');

        // Prometheus counter for reclaim events
        this.metricsRegistry.counter('room_reclaim_count', { room: roomId }).inc();

        if (this._onRoomReclaimed) {
          this._onRoomReclaimed(roomId, handle.metadata);
        }

        // TODO (hub#811 follow-up):
        // 1. Trigger recording recovery: if the dead pod was recording this channel,
        //    start a new recording on this pod
        // 2. Rebuild mesh pipes: new owner needs pipe transports to fan out producers
        // These require access to recordingManager and meshPipeManager from app layer
      }
    });

    this._started = true;
    log.info({ nodeId: this.nodeId, clusterPort, seedNodes }, 'initialized');
  }

  async shutdown() {
    if (!this._started) return;

    if (this._bridge) {
      await this._bridge.stop();
    }

    if (this._cluster) {
      await this._cluster.stop();
    }

    this._started = false;
    log.info({ nodeId: this.nodeId }, 'shut down');
  }

  /**
   * Register a callback for when an orphaned room is reclaimed on this node
   * after the original owning node failed. The callback receives (roomId, metadata).
   */
  set onRoomReclaimed(fn) {
    this._onRoomReclaimed = fn;
  }

  // --- Accessors ---

  get cluster() { return this._cluster; }
  get router() { return this._cluster?.router; }
  get pubsub() { return this._cluster?.pubsub; }
  get registry() { return this._cluster?.registry; }
  get metrics() { return this.metricsRegistry; }

  /** Scoped proxy for room resources (entity IDs prefixed `rooms:`) */
  get roomScope() {
    return this._cluster?.scope('rooms');
  }

  /** Scoped proxy for pipe transport resources (entity IDs prefixed `pipes:`) */
  get pipeScope() {
    return this._cluster?.scope('pipes');
  }

  /** Scoped proxy for piped producer resources */
  get producerScope() {
    return this._cluster?.scope('pipeproducers');
  }

  /** Scoped proxy for stream resources */
  get streamScope() {
    return this._cluster?.scope('streams');
  }

  // --- Cluster queries ---

  /**
   * Returns alive members in a shape compatible with the old coordinator's
   * GET /api/nodes response.
   */
  getAliveNodes() {
    if (!this._cluster) return [];

    const members = [];
    for (const [id, info] of this._cluster.clusterManager.getMembership()) {
      if (info.status === 'ALIVE' || info.status === 'SUSPECT') {
        members.push({
          id,
          nodeId: id,
          host: info.address || 'localhost',
          port: info.port || 0,
          status: info.status === 'ALIVE' ? 'active' : 'suspect',
          load: this.placement.getNodeLoad(id),
        });
      }
    }
    return members;
  }

  /**
   * Constructs visualization data for the cluster dashboard.
   * Same shape as the old ClusterCoordinator.getVisualizationData().
   */
  getVisualizationData() {
    const nodes = [];
    const edges = [];

    // Build node list from membership
    const aliveNodes = this.getAliveNodes();
    for (const node of aliveNodes) {
      nodes.push({
        id: node.nodeId,
        type: 'sfu',
        label: node.nodeId,
        status: node.status,
        load: node.load,
        host: node.host,
        port: node.port,
      });
    }

    // Build edges from owned resources
    if (this._cluster) {
      const owned = this._cluster.router.getAllResources();
      for (const handle of owned) {
        const resourceId = handle.resourceId || handle.entityId;
        if (!resourceId) continue;

        // Parse scoped resource IDs
        let type = 'resource';
        let label = resourceId;
        if (resourceId.startsWith('rooms:')) {
          type = 'room';
          label = resourceId.replace('rooms:', '');
        } else if (resourceId.startsWith('pipes:')) {
          type = 'pipe';
          label = resourceId.replace('pipes:', '');
        }

        nodes.push({
          id: resourceId,
          type,
          label,
          owner: handle.ownerNodeId,
        });

        edges.push({
          source: handle.ownerNodeId,
          target: resourceId,
          type: 'owns',
        });
      }
    }

    return { nodes, edges, timestamp: Date.now() };
  }

  /**
   * Publish this node's current SFU load so other nodes can use it
   * for placement decisions.
   */
  publishLoad(load) {
    // Update local placement cache
    this.placement.updateNodeLoad(this.nodeId, load);

    // Update metrics registry gauges
    this.metricsRegistry.gauge('sfu.node.load', { nodeId: this.nodeId }).set(load);

    // Broadcast to cluster
    if (this._cluster && this._started) {
      this._cluster.pubsub.publish('sfu:metrics', {
        nodeId: this.nodeId,
        load,
        timestamp: Date.now(),
      });
    }
  }
}

module.exports = ClusterAdapter;
