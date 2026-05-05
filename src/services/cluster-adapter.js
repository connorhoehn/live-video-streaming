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
  HintedHandoffQueue,
} = require('distributed-core');

const MediaSoupLoadPlacement = require('../placement/MediaSoupLoadPlacement');
const clusterMetrics = require('../observability/cluster-metrics');

class ClusterAdapter {
  /**
   * @param {string} nodeId
   * @param {object} config
   * @param {string} config.redisUrl - Redis connection URL (used only when pubsubType='redis')
   * @param {number} config.clusterPort - TCP port for gossip transport
   * @param {string[]} config.seedNodes - Peer addresses for cluster discovery (e.g. ['localhost:4101'])
   * @param {object} [config.failureDetection] - Override failure detection timing
   * @param {number} [config.failureDetection.heartbeatMs=1000]
   * @param {number} [config.failureDetection.deadTimeoutMs=6000]
   * @param {string} [config.registryType='crdt'] - Entity registry type
   * @param {string} [config.pubsubType='memory'] - PubSub backend: 'memory' (gossip-native) or 'redis'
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

  async initialize() {
    if (this._started) return;

    const {
      redisUrl = 'redis://localhost:6377',
      clusterPort = 4100,
      seedNodes = [],
      failureDetection = {},
      registryType = 'crdt',
      pubsubType = 'memory',
    } = this.config;

    const pubsubConfig = pubsubType === 'redis'
      ? { type: 'redis', url: redisUrl }
      : { type: 'memory' };

    // Construct an in-memory HintedHandoffQueue so the Cluster facade
    // instantiates PeerMessaging on the non-Raft path. PeerMessaging is
    // required for on-demand cross-pod pipe-pull requests.
    this._hintedHandoff = new HintedHandoffQueue();

    this._cluster = await Cluster.create({
      nodeId: this.nodeId,
      topic: 'sfu-cluster',
      pubsub: pubsubConfig,
      transport: {
        type: 'tcp',
        address: '0.0.0.0',
        announceAddress: process.env.MESH_ANNOUNCED_IP || process.env.POD_IP || '127.0.0.1',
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
      hintedHandoff: this._hintedHandoff,
    });

    await this._cluster.start();

    // Log cluster membership events for debugging cross-pod gossip
    this._cluster.clusterManager.on('member:joined', (info) => {
      console.log(`[CLUSTER] member joined: ${info.id || info.nodeId || JSON.stringify(info)}`);
    });
    this._cluster.clusterManager.communication.on('communication-error', (evt) => {
      console.error(`[CLUSTER] communication error: ${evt.operation} -> ${evt.target}: ${evt.error?.message}`);
    });

    // Retry cluster join if we haven't seen any peers after initial startup.
    // Handles the race where all pods start simultaneously and the seed node
    // isn't listening yet when non-seed pods first call joinCluster().
    if (seedNodes.length > 0) {
      const retryJoin = async (attempts = 3, delayMs = 3000) => {
        for (let i = 0; i < attempts; i++) {
          await new Promise(r => setTimeout(r, delayMs));
          const membership = this._cluster.clusterManager.getMembership();
          const peerCount = [...membership].filter(([id]) => id !== this.nodeId).length;
          if (peerCount > 0) return;
          console.log(`[CLUSTER] no peers after ${(i + 1) * delayMs}ms, re-joining...`);
          await this._cluster.clusterManager.joinCluster().catch(() => {});
        }
      };
      retryJoin().catch(() => {});
    }

    // Wire FailureDetectorBridge — on node failure, automatically orphan
    // resources owned by the dead node so AutoReclaimPolicy can reclaim them.
    this._bridge = new FailureDetectorBridge(
      this._cluster.failureDetector,
      { router: this._cluster.router },
      { handleSuspected: false }
    );
    await this._bridge.start();

    // --- Prometheus metrics wiring (Phase 1 + 2) ---
    this._wireMetrics();

    // Subscribe to cross-node load broadcasts so the placement strategy
    // can make informed decisions.
    this._cluster.pubsub.subscribe('sfu:metrics', (topic, payload) => {
      if (payload && payload.nodeId && typeof payload.load === 'number') {
        this.placement.updateNodeLoad(payload.nodeId, payload.load);
      }
    });

    // Listen for room reclaim events. When a node dies and AutoReclaimPolicy
    // re-claims its orphaned rooms on this node, fire the onRoomReclaimed
    // callback so the app layer can re-create the room shell.
    this._cluster.router.on('resource:claimed', (handle) => {
      const resourceId = handle.resourceId || handle.entityId;
      if (resourceId && resourceId.startsWith('rooms:')) {
        const roomId = resourceId.replace('rooms:', '');
        console.log(`[ClusterAdapter] Room reclaimed on ${this.nodeId}: ${roomId}`);
        if (this._onRoomReclaimed) {
          this._onRoomReclaimed(roomId, handle.metadata);
        }
      }
    });

    this._started = true;
    console.log(`[ClusterAdapter] ${this.nodeId} initialized (port ${clusterPort}, seed: [${seedNodes.join(', ')}])`);
  }

  _wireMetrics() {
    const cm = this._cluster.clusterManager;
    const fd = this._cluster.failureDetector;
    const router = this._cluster.router;

    const syncMembership = () => {
      const membership = cm.getMembership();
      let size = 0;
      for (const [id, info] of membership) {
        size++;
        const status = info.status === 'ALIVE' ? 2 : info.status === 'SUSPECT' ? 1 : 0;
        clusterMetrics.setMemberStatus(id, status);
      }
      clusterMetrics.setClusterSize(size);
    };

    cm.on('member:joined', syncMembership);
    cm.on('member:left', syncMembership);
    cm.on('membership:updated', syncMembership);
    syncMembership();

    fd.on('node-failed', (nodeId) => {
      clusterMetrics.setMemberStatus(nodeId, 0);
    });
    fd.on('node-recovered', (nodeId) => {
      clusterMetrics.setMemberStatus(nodeId, 2);
    });

    router.on('resource:orphaned', () => {
      clusterMetrics.incOrphaned();
    });

    const syncOwned = () => {
      const all = router.getAllResources();
      const local = all.filter(h => (h.ownerNodeId || h.owner) === this.nodeId);
      clusterMetrics.setOwnedLocally(local.length);
    };
    router.on('resource:claimed', () => syncOwned());
    syncOwned();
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
    console.log(`[ClusterAdapter] ${this.nodeId} shut down`);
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

  /** Scoped proxy for source producer resources (cross-pod pipe-pull) */
  get sourceProducerScope() {
    return this._cluster?.scope('srcproducers');
  }

  /** PeerMessaging instance for direct cross-pod request/response */
  get peer() {
    return this._cluster?.peer;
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
          host: info.metadata?.address || info.address || 'localhost',
          port: info.metadata?.port || info.port || 0,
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
