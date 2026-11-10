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
const { PeerMessageDispatcher } = require('distributed-core/messaging/peer');

const MediaSoupLoadPlacement = require('../placement/MediaSoupLoadPlacement');

class ClusterAdapter {
  /**
   * @param {string} nodeId
   * @param {object} config
   * @param {string} [config.pubsubType='memory'] - PubSub type: 'memory' (gossip-native) or 'redis'
   * @param {string} [config.redisUrl] - Redis connection URL (required when pubsubType='redis')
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
    // PeerMessageDispatcher is constructed lazily by the `peerDispatcher`
    // accessor over the cluster's built-in PeerMessaging (always non-null
    // since distributed-core v0.19.0).
    this._peerDispatcher = null;
    this._started = false;

    // Memoization of getAliveNodes() — see E1 audit finding #10.
    //
    // The call iterates `getMembership()` Map and builds a fresh array per
    // call. Hot callers are app.js' 5s metrics loop, the 307-redirect
    // owner-alive check on every WHIP, /api/nodes, /api/cluster/snapshot
    // aggregate fan-outs, RouterManager.fetchRemoteRouters, and
    // getVisualizationData. At 50 pods that's O(k^2) per cluster heartbeat
    // for no behavioral benefit — peer alive-ness only changes on gossip
    // membership transitions, which we already get push-events for.
    //
    // Default TTL is 250ms — well below the 1s heartbeat / 6s dead-timeout
    // gossip cadence. Cache is invalidated synchronously whenever the
    // cluster emits member:joined / member:left / member:updated /
    // membership:updated so the freshness floor is event-driven, not TTL-
    // driven. The TTL exists only for the case where event subscription
    // failed (cluster facade interface mismatch in some testing harnesses)
    // — in that fallback path we shorten the TTL to 100ms (see
    // _wireMembershipInvalidation).
    this._aliveNodesCache = { value: null, ts: 0 };
    this._aliveIdSetCache = { value: null, ts: 0 }; // Set<nodeId>, co-cached with _aliveNodesCache
    this._aliveNodesCacheTtlMs = config.aliveNodesCacheTtlMs || 250;
    this._aliveNodesEventsWired = false;
  }

  async initialize() {
    if (this._started) return;

    const {
      pubsubType = process.env.CLUSTER_PUBSUB || 'memory',
      redisUrl = 'redis://localhost:6377',
      clusterPort = 4100,
      seedNodes = [],
      failureDetection = {},
      registryType = 'crdt',
    } = this.config;

    if (pubsubType === 'redis' && !redisUrl) {
      throw new Error('ClusterAdapter: redisUrl is required when pubsubType is redis');
    }

    const pubsubConfig = pubsubType === 'redis'
      ? { type: 'redis', url: redisUrl }
      : { type: 'memory' };

    // distributed-core's createTransport defaults `address` to '127.0.0.1'
    // (DEFAULT_NODE_OPTIONS.address — the docstring on ClusterTransportConfig
    // claims '0.0.0.0' but the code disagrees). On bare-metal / single-host
    // setups that default is fine, but in k8s pods cannot reach each other
    // on 127.0.0.1, so gossip stays singleton and no cross-pod pubsub flows.
    //
    // Explicit:
    //   - address: bind on all interfaces so peers can connect.
    //   - announceAddress: the routable address peers should dial back on.
    //     Defaults to POD_IP/HOST env (set by the k8s manifest via the
    //     downward API) — set in app.js loadConfig as `this.host`.
    const listenAddress = process.env.CLUSTER_LISTEN_ADDRESS || '0.0.0.0';
    const announceAddress =
      process.env.CLUSTER_ANNOUNCE_ADDRESS ||
      process.env.POD_IP ||
      process.env.HOST ||
      undefined; // let dcore default to listenAddress when nothing routable available

    // dcore lock backend (`cluster.lock`). With the CRDT registry the default
    // `distributed` backend gives no cross-node exclusion: concurrent
    // acquires LWW-merge and every pod "wins" (split-brain — see
    // `.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md` and dcore's
    // ClusterLocksConfig docs). No manifest sets CLUSTER_PUBSUB=redis, so in
    // production this is that backend. Nothing that needs mutual exclusion
    // may rely on it when Redis exists: singletons and channel ownership use
    // FencedLeaseStore, and `coordination.lock` (src/cluster/coordination.js)
    // uses a FencedLease over the process's Redis client whenever there is
    // one, falling back to this lock only in Redis-less single-node setups.
    const locksConfig = pubsubType === 'redis'
      ? { backend: 'redis', redis: { url: redisUrl } }
      : undefined;

    this._cluster = await Cluster.create({
      nodeId: this.nodeId,
      topic: 'sfu-cluster',
      pubsub: pubsubConfig,
      transport: {
        type: 'tcp',
        port: clusterPort,
        address: listenAddress,
        announceAddress,
        seedNodes,
      },
      registry: { type: registryType },
      locks: locksConfig,
      placement: this.placement,
      failureDetection: {
        heartbeatMs: failureDetection.heartbeatMs || 1000,
        deadTimeoutMs: failureDetection.deadTimeoutMs || 6000,
      },
      autoReclaim: { jitterMs: 500 },
      metrics: this.metricsRegistry,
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
      } else if (resourceId && resourceId.startsWith('channels:')) {
        const arn = resourceId.slice(9);
        console.log(`[ClusterAdapter] Channel reclaimed on ${this.nodeId}: ${arn}`);
        if (this._onChannelReclaimed) {
          this._onChannelReclaimed(arn, handle.metadata);
        }
      }
    });

    this._wireMembershipInvalidation();

    this._started = true;
    console.log(`[ClusterAdapter] ${this.nodeId} initialized (port ${clusterPort}, seed: [${seedNodes.join(', ')}])`);
  }

  /**
   * Subscribe to membership transitions on the cluster manager so we can
   * invalidate the alive-nodes cache the moment the membership map changes.
   *
   * Event names match distributed-core's ClusterManager EventEmitter contract
   * (see src/cluster/ClusterManager.ts:181-193):
   *   - member:joined       (NodeInfo)
   *   - member:left         (nodeId)
   *   - member:updated      (NodeInfo)  -- status flips (ALIVE/SUSPECT/DEAD)
   *   - membership:updated  (Map<id, MembershipEntry>)
   *
   * If the cluster facade exposes a different interface (e.g. in unit-test
   * harnesses that stub Cluster.create), we fall back to a shorter TTL so
   * the cache still cuts cost without risking stale-by-seconds reads.
   */
  _wireMembershipInvalidation() {
    const cm = this._cluster && this._cluster.clusterManager;
    if (!cm || typeof cm.on !== 'function') {
      // Subscription path unavailable — shorten TTL so the cost reduction
      // still applies but staleness is bounded to ~100ms.
      this._aliveNodesCacheTtlMs = Math.min(this._aliveNodesCacheTtlMs, 100);
      return;
    }

    const invalidate = () => {
      this._aliveNodesCache = { value: null, ts: 0 };
      this._aliveIdSetCache = { value: null, ts: 0 };
    };

    try {
      cm.on('member:joined', invalidate);
      cm.on('member:left', invalidate);
      cm.on('member:updated', invalidate);
      cm.on('membership:updated', invalidate);
      this._aliveNodesEventsWired = true;
    } catch (err) {
      // Defensive: if any subscription throws, drop to TTL-only mode.
      this._aliveNodesCacheTtlMs = Math.min(this._aliveNodesCacheTtlMs, 100);
      console.warn(
        `[ClusterAdapter] membership-event subscription failed (${err && err.message}); ` +
        `falling back to ${this._aliveNodesCacheTtlMs}ms TTL-only cache`
      );
    }
  }

  async shutdown() {
    if (!this._started) return;

    // Stop the dispatcher first so handlers stop receiving, then the bridge
    // + cluster. The cluster's internal PeerMessaging is started/stopped by
    // cluster.start()/stop() since distributed-core v0.19.0 — no separate
    // teardown needed here.
    if (this._peerDispatcher) {
      try { this._peerDispatcher.stop(); } catch (_) {}
      this._peerDispatcher = null;
    }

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
   * The cluster's PeerMessaging instance, always non-null after
   * `initialize()` returns. Returns null only before `initialize()` has
   * been called.
   *
   * Since distributed-core v0.19.0 `Cluster.create()` constructs and starts
   * PeerMessaging unconditionally, retiring the lazy-build workaround we
   * needed in v0.18.x when the facade only wired it for Raft mode.
   *
   * Outbound RPCs use this directly via `peerMessaging.sendToPeer(...)` /
   * `peerMessaging.requestPeer(...)`. Inbound dispatch goes through the
   * `peerDispatcher` accessor below.
   */
  get peerMessaging() {
    return this._cluster ? this._cluster.peer : null;
  }

  /**
   * Lazy-constructed PeerMessageDispatcher over the same PeerMessaging
   * instance exposed by `peerMessaging`. Returns null before initialize().
   *
   * Consumers register handlers via `handle(topic, fn)` / `handleRequest(topic, fn)`
   * BEFORE calling `dispatcher.start()`. Once started, new `handle()` calls
   * are queued for the next `start()` and won't take effect. start() is
   * idempotent.
   */
  get peerDispatcher() {
    if (!this._cluster) return null;
    if (this._peerDispatcher) return this._peerDispatcher;
    const peer = this.peerMessaging;
    if (!peer) return null;

    this._peerDispatcher = new PeerMessageDispatcher({ peerMessaging: peer });
    return this._peerDispatcher;
  }

  /**
   * Register a callback for when an orphaned room is reclaimed on this node
   * after the original owning node failed. The callback receives (roomId, metadata).
   */
  set onRoomReclaimed(fn) {
    this._onRoomReclaimed = fn;
  }

  /**
   * Register a callback for when an orphaned channel is reclaimed on this node
   * after the original owning node failed. The callback receives (arn, metadata).
   * Phase 2: used to re-establish channel state after node failure.
   */
  set onChannelReclaimed(fn) {
    this._onChannelReclaimed = fn;
  }

  // --- Accessors ---

  get started() { return this._started; }
  get cluster() { return this._cluster; }
  get clusterManager() { return this._cluster?.clusterManager; }
  get router() { return this._cluster?.router; }
  get pubsub() { return this._cluster?.pubsub; }
  get registry() { return this._cluster?.registry; }
  get lock() { return this._cluster?.lock || null; }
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
   * GET /api/nodes response — `{id, nodeId, host, port, status, load}`.
   *
   * **The reported `port` is the HTTP API port (process.env.PORT, default 3001),
   * NOT the cluster gossip port.** Distributed-core's `MembershipEntry.metadata.port`
   * is the gossip TCP port (e.g. 4101), which is not addressable over HTTP.
   * MeshPipeManager and other consumers of this API expect HTTP-reachable
   * `host:port` to POST to /api/mesh/pipe/*; using the gossip port would cause
   * silent connection failures.
   *
   * The peer address (`host`) is gossip-stamped from each peer's
   * `announceAddress` (set by ClusterAdapter.initialize() to POD_IP) into
   * `info.metadata.address`. Previously this read `info.address` directly
   * (which doesn't exist on NodeInfo — see distributed-core/src/cluster/types.ts:13)
   * and fell back to `process.env.POD_IP` (the LOCAL pod's IP), causing every
   * peer in the returned list to be reported with the local pod's own IP. That
   * silently broke cross-pod fan-out in dcore mode (.agent/DCORE-FLIP-FINDINGS-2026-05-12.md
   * defect 2b): MeshPipeManager's HTTP POSTs to "peers" actually hit localhost.
   */
  getAliveNodes() {
    if (!this._cluster) return [];

    // Memoized — see _aliveNodesCache notes in the constructor. The cache
    // is invalidated push-style on any membership delta, with TTL acting as
    // a belt-and-braces upper bound on staleness.
    const now = Date.now();
    const cache = this._aliveNodesCache;
    if (cache.value && (now - cache.ts) < this._aliveNodesCacheTtlMs) {
      return cache.value;
    }

    const members = this._buildAliveNodes();
    this._aliveNodesCache = { value: members, ts: now };
    return members;
  }

  /**
   * Memoized Set<nodeId> of alive members. Hot-path callers like the
   * pre-WHIP middleware do `aliveIds.has(owner.nodeId)` to gate
   * cross-pod redirects; building a Set per request was O(N) alloc.
   * Co-invalidates with `_aliveNodesCache` on membership delta events.
   *
   * @returns {Set<string>}
   */
  aliveIdSet() {
    if (!this._cluster) return new Set();
    const now = Date.now();
    const cache = this._aliveIdSetCache;
    if (cache.value && (now - cache.ts) < this._aliveNodesCacheTtlMs) {
      return cache.value;
    }
    const nodes = this.getAliveNodes(); // hits its own cache
    const set = new Set();
    for (const n of nodes) set.add(n.id);
    this._aliveIdSetCache = { value: set, ts: now };
    return set;
  }

  _buildAliveNodes() {
    const httpApiPort = parseInt(process.env.PORT, 10) || 3001;

    const members = [];
    for (const [id, info] of this._cluster.clusterManager.getMembership()) {
      if (info.status !== 'ALIVE' && info.status !== 'SUSPECT') continue;

      // Local node falls back to env vars (its own metadata may not yet be
      // gossiped to itself in single-pod boots). Peers MUST come from
      // metadata.address — anything else is wrong.
      const isLocal = id === this.nodeId;
      const peerHost = info.metadata && info.metadata.address
        ? info.metadata.address
        : (isLocal ? (process.env.POD_IP || process.env.HOST || 'localhost') : null);
      if (!peerHost) continue;

      members.push({
        id,
        nodeId: id,
        host: peerHost,
        port: httpApiPort,
        status: info.status === 'ALIVE' ? 'active' : 'suspect',
        load: this.placement.getNodeLoad(id),
      });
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
