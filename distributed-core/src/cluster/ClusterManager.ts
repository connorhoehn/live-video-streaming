import { EventEmitter } from 'events';
import { Transport } from '../transport/Transport';
import { Message } from '../types';
import { MembershipTable } from './membership/MembershipTable';
import { GossipStrategy } from '../gossip/GossipStrategy';
import { ConsistentHashRing } from '../routing/ConsistentHashRing';
import { BootstrapConfig } from '../config/BootstrapConfig';
import { FailureDetector } from '../monitoring/FailureDetector';
import { KeyManager, } from '../identity/KeyManager';
import { 
  NodeInfo, 
  MembershipEntry,
  ClusterHealth,
  ClusterMetadata,
  ClusterTopology,
  QuorumOptions,
  PartitionInfo
} from './types';

// Import new modular components
import { IClusterManagerContext } from './core/IClusterManagerContext';
import { ClusterLifecycle } from './lifecycle/ClusterLifecycle';
import { ClusterCommunication } from '../messaging/cluster/ClusterCommunication';
import { ClusterIntrospection } from './introspection/ClusterIntrospection';
import { ClusterSecurity } from '../identity/keys/ClusterSecurity';
import { ClusterQuorum } from './quorum/ClusterQuorum';
import { ClusterRouting } from '../routing/ClusterRouting';
import { LifecycleAware } from '../common/LifecycleAware';

export class ClusterManager extends EventEmitter implements IClusterManagerContext, LifecycleAware {
  // Core components (exposed via IClusterManagerContext)
  readonly membership: MembershipTable;
  readonly gossipStrategy: GossipStrategy;
  readonly hashRing: ConsistentHashRing;
  readonly failureDetector: FailureDetector;
  readonly keyManager: KeyManager;
  readonly transport: Transport;
  readonly config: BootstrapConfig;
  readonly localNodeId: string;
  
  // Internal state
  private _started = false;
  recentUpdates: NodeInfo[] = [];
  // Seed with current wall-clock so a freshly-started pod that re-uses an
  // existing nodeId (e.g., StatefulSet recreate) beats any stale gossip
  // entry that survivor pods may have for the prior incarnation.
  // MembershipTable.updateNode rejects an incoming update if
  // `incoming.version < existing.version`. Without the wall-clock seed,
  // the new pod started at version=1 and was silently dropped by any
  // survivor that had observed the prior pod past version=1, causing the
  // new pod's IP to never propagate (see
  // live-video-streaming/.agent/DCORE-FLIP-FINDINGS-2026-05-12.md K-series
  // and the upstream defect raised 2026-05-13).
  private localVersion = Date.now();

  // Modular components
  private lifecycle: ClusterLifecycle;
  private communication: ClusterCommunication;
  private introspection: ClusterIntrospection;
  private security: ClusterSecurity;
  private quorum: ClusterQuorum;
  private routing: ClusterRouting;

  // Bound handler references stored once so start() and stop() use the same function identity.
  private readonly _boundHandleMemberJoined: (nodeInfo: NodeInfo) => void;
  private readonly _boundHandleMemberLeft: (nodeId: string) => void;
  private readonly _boundHandleMemberUpdated: (nodeInfo: NodeInfo) => void;
  private readonly _boundHandleMembershipUpdated: (membership: Map<string, MembershipEntry>) => void;
  private readonly _boundHandleTransportMessage: (message: Message) => void;

  constructor(
    localNodeId: string,
    transport: Transport,
    config: BootstrapConfig,
    virtualNodesPerNode = 100,
    /**
     * Per-node metadata. `zone` here is preserved for backwards
     * compatibility with pre-multi-AZ callers; when
     * `config.topology.localZone` is set, that takes precedence and
     * is stamped onto every outbound membership record.
     */
    private nodeMetadata: { region?: string; zone?: string; role?: string; tags?: Record<string, string> } = {},
    lifecycleConfig?: {
      shutdownTimeout?: number;
      drainTimeout?: number;
      enableAutoRebalance?: boolean;
      rebalanceThreshold?: number;
      enableGracefulShutdown?: boolean;
      maxShutdownWait?: number;
    }
  ) {
    super();

    // Initialize readonly properties
    this.localNodeId = localNodeId;
    this.transport = transport;
    this.config = config;
    
    // Get actual transport info for local node
    const transportInfo = transport.getLocalNodeInfo();
    const localNode = {
      id: localNodeId,
      address: transportInfo.address,
      port: transportInfo.port
    };
    
    this.membership = new MembershipTable(localNodeId);
    this.gossipStrategy = new GossipStrategy(localNodeId, transport, config.gossipInterval, config.enableLogging);
    this.hashRing = new ConsistentHashRing(virtualNodesPerNode);
    
    // Initialize key manager for secure communications
    this.keyManager = new KeyManager({
      ...config.keyManager,
      enableLogging: config.enableLogging
    });
    
    // Initialize failure detector
    this.failureDetector = new FailureDetector(
      this.localNodeId,
      localNode,
      transport,
      this.membership,
      config.failureDetector
    );

        // Initialize modular components - prefer explicit lifecycleConfig over config.lifecycle
    const effectiveLifecycleConfig = lifecycleConfig || config.lifecycle || {};
    this.lifecycle = new ClusterLifecycle({
      shutdownTimeout: effectiveLifecycleConfig.shutdownTimeout || 10000,
      drainTimeout: effectiveLifecycleConfig.drainTimeout || 30000,
      enableAutoRebalance: effectiveLifecycleConfig.enableAutoRebalance ?? true,
      rebalanceThreshold: effectiveLifecycleConfig.rebalanceThreshold || 0.1,
      enableGracefulShutdown: effectiveLifecycleConfig.enableGracefulShutdown ?? true,
      maxShutdownWait: effectiveLifecycleConfig.maxShutdownWait || 5000
    });
    this.lifecycle.setContext(this);

    this.communication = new ClusterCommunication({
      gossipInterval: config.gossipInterval,
      gossipFanout: 3,
      joinTimeout: 5000,
      antiEntropy: {
        enabled: true,
        interval: 30000,
        forceFullSync: false
      }
    });
    this.communication.setContext(this);

    this.introspection = new ClusterIntrospection();
    this.introspection.setContext(this);

    this.security = new ClusterSecurity();
    this.security.setContext(this);

    this.quorum = new ClusterQuorum();
    this.quorum.setContext(this);

    this.routing = new ClusterRouting();
    this.routing.setContext(this);
    
    // Build bound handlers once so start() and stop() share the same references.
    // MembershipTable dual-emits; we listen on the canonical colon-form names and
    // re-emit under both names so ClusterManager subscribers on either name still
    // receive the event.
    this._boundHandleMemberJoined = (nodeInfo: NodeInfo) => {
      this.emitRenamed('member-joined', 'member:joined', nodeInfo);
    };
    this._boundHandleMemberLeft = (nodeId: string) => {
      this.emitRenamed('member-left', 'member:left', nodeId);
    };
    this._boundHandleMemberUpdated = (nodeInfo: NodeInfo) => {
      this.emitRenamed('member-updated', 'member:updated', nodeInfo);
    };
    this._boundHandleMembershipUpdated = (membership: Map<string, MembershipEntry>) => {
      this.hashRing.rebuild(Array.from(membership.values()).filter(entry => entry.status === 'ALIVE'));
      this.emitRenamed('membership-updated', 'membership:updated', membership);
    };
    this._boundHandleTransportMessage = (message: Message) => {
      this.communication.handleMessage(message);
    };

    // Attach the membership bridge listeners eagerly so consumers that subscribe
    // to ClusterManager events without first calling start() (e.g. unit tests
    // that exercise the dual-emit deprecation bridge) still receive events.
    // start()/stop() use the same bound references, so cycling the lifecycle
    // does not leak duplicate listeners.
    this._attachMembershipListeners();
  }

  private _membershipListenersAttached = false;

  private _attachMembershipListeners(): void {
    if (this._membershipListenersAttached) return;
    this.membership.on('member:joined', this._boundHandleMemberJoined);
    this.membership.on('member:left', this._boundHandleMemberLeft);
    this.membership.on('member:updated', this._boundHandleMemberUpdated);
    this.membership.on('membership:updated', this._boundHandleMembershipUpdated);
    this._membershipListenersAttached = true;
  }

  private _detachMembershipListeners(): void {
    if (!this._membershipListenersAttached) return;
    this.membership.removeListener('member:joined', this._boundHandleMemberJoined);
    this.membership.removeListener('member:left', this._boundHandleMemberLeft);
    this.membership.removeListener('member:updated', this._boundHandleMemberUpdated);
    this.membership.removeListener('membership:updated', this._boundHandleMembershipUpdated);
    this._membershipListenersAttached = false;
  }

  isStarted(): boolean {
    return this._started;
  }

  /**
   * Emit both legacy and canonical event names during the deprecation window.
   * Callers should migrate to the new name; old name support will be removed in
   * a future release.
   */
  private emitRenamed(oldName: string, newName: string, ...args: unknown[]): void {
    this.emit(newName, ...args);
    this.emit(oldName, ...args);
  }

  async start(): Promise<void> {
    if (this._started) return;

    // Re-attach membership listeners if a previous stop() detached them.
    // The flag inside _attachMembershipListeners ensures no duplicates if they
    // were already attached by the constructor.
    this._attachMembershipListeners();

    // Set up message handling delegation to communication module using a stable
    // bound reference so stop() can remove the exact same function.
    this.transport.onMessage(this._boundHandleTransportMessage);

    // Use lifecycle module for startup
    await this.lifecycle.start();

    // Start communication (gossip and join cluster)
    this.communication.startGossipTimer();
    await this.communication.joinCluster();

    // Start introspection tracking after cluster is started
    if (this.introspection && typeof this.introspection.startTracking === 'function') {
      this.introspection.startTracking();
    }

    this._started = true;
    this.emitRenamed('started', 'lifecycle:started');
  }

  async stop(): Promise<void> {
    if (!this._started) return;

    // Stop communication first
    this.communication.stopGossipTimer();

    // Stop failure detection
    if (this.failureDetector) {
      this.failureDetector.stop();
    }

    // Clean up introspection timers and listeners
    if (this.introspection) {
      this.introspection.destroy();
    }

    // Use lifecycle module for shutdown
    await this.lifecycle.stop();

    // Unregister listeners on upstream emitters using the same bound references
    // registered in start()/constructor. This prevents leaks across
    // start()/stop()/start() cycles.
    this._detachMembershipListeners();
    this.transport.removeMessageListener(this._boundHandleTransportMessage);

    this._started = false;
    this.emitRenamed('stopped', 'lifecycle:stopped');

    // Remove all event listeners to prevent memory leaks on this emitter itself
    this.removeAllListeners();
  }

  /**
   * Get local node info (required by IClusterManagerContext).
   *
   * When `config.topology.localZone` is configured, that value is
   * stamped on the returned NodeInfo as both a first-class `zone`
   * field and on `metadata.zone`. Otherwise the legacy
   * `nodeMetadata.zone` (if any) is used.
   */
  getLocalNodeInfo(): NodeInfo {
    // Get actual address and port from transport
    const transportInfo = this.transport.getLocalNodeInfo();

    const topologyZone = this.config.topology?.localZone;
    const effectiveZone = topologyZone ?? this.nodeMetadata.zone;

    const info: NodeInfo = {
      id: this.localNodeId,
      status: 'ALIVE',
      lastSeen: Date.now(),
      version: this.localVersion,
      metadata: {
        address: transportInfo.address,
        port: transportInfo.port,
        role: this.nodeMetadata.role || 'node',
        region: this.nodeMetadata.region,
        zone: effectiveZone,
        tags: this.nodeMetadata.tags
      }
    };
    if (effectiveZone !== undefined) {
      info.zone = effectiveZone;
    }
    return info;
  }

  /**
   * Returns the local node's zone. For single-AZ deployments (no
   * `topology` config and no legacy `nodeMetadata.zone`), returns
   * `'default'`.
   */
  getZone(): string {
    return this.config.topology?.localZone ?? this.nodeMetadata.zone ?? 'default';
  }

  /**
   * Validate an inbound membership record against the configured
   * topology. Multi-AZ clusters drop records with missing or unknown
   * zones unless `allowExtraZones` is set.
   *
   * The local node always passes validation — it's our own record.
   *
   * Single-AZ clusters always accept (returns true).
   */
  validateIncomingMembership(nodeInfo: NodeInfo): boolean {
    const topology = this.config.topology;
    if (!topology || topology.mode !== 'multi-az') {
      return true;
    }
    if (nodeInfo.id === this.localNodeId) {
      return true;
    }
    const zone = nodeInfo.zone ?? nodeInfo.metadata?.zone;
    if (!zone) {
      if (this.config.enableLogging) {
        this.emit('log:warn', {
          component: 'ClusterManager',
          nodeId: this.localNodeId,
          message: `dropping multi-AZ membership update from '${nodeInfo.id}': missing zone`,
        });
      }
      this.emit('topology:invalid-membership', {
        nodeId: nodeInfo.id,
        reason: 'missing-zone',
      });
      return false;
    }
    const expected = topology.expectedZones ?? [];
    if (!expected.includes(zone)) {
      if (topology.allowExtraZones) {
        if (this.config.enableLogging) {
          this.emit('log:warn', {
            component: 'ClusterManager',
            nodeId: this.localNodeId,
            message: `accepting membership update from '${nodeInfo.id}' with extra zone '${zone}' (not in expectedZones)`,
          });
        }
        this.emit('topology:extra-zone', { nodeId: nodeInfo.id, zone });
        return true;
      }
      if (this.config.enableLogging) {
        this.emit('log:warn', {
          component: 'ClusterManager',
          nodeId: this.localNodeId,
          message: `dropping membership update from '${nodeInfo.id}': zone '${zone}' not in expectedZones [${expected.join(', ')}]`,
        });
      }
      this.emit('topology:invalid-membership', {
        nodeId: nodeInfo.id,
        zone,
        reason: 'unknown-zone',
      });
      return false;
    }
    return true;
  }

  /**
   * Add node info to recent updates buffer (required by IClusterManagerContext)
   */
  addToRecentUpdates(nodeInfo: NodeInfo): void {
    this.recentUpdates.push(nodeInfo);
    
    // Keep buffer size reasonable
    if (this.recentUpdates.length > 10) {
      this.recentUpdates = this.recentUpdates.slice(-10);
    }
  }

  /**
   * Check if cluster is bootstrapped (required by IClusterManagerContext)
   */
  isBootstrapped(): boolean {
    return this._started && this.membership.getAllMembers().length > 0;
  }

  /**
   * Get cluster size (required by IClusterManagerContext)
   */
  getClusterSize(): number {
    return this.membership.getAllMembers().length;
  }

  /**
   * Rebuild consistent hash ring from current membership
   */
  rebuildHashRing(): void {
    const aliveMembers = this.membership.getAliveMembers();
    this.hashRing.rebuild(aliveMembers);
  }

  /**
   * Join cluster via seed nodes (delegates to communication module)
   */
  async joinCluster(): Promise<void> {
    return this.communication.joinCluster();
  }

  /**
   * Start gossip timer (delegates to communication module)
   */
  startGossipTimer(): void {
    this.communication.startGossipTimer();
  }

  /**
   * Stop gossip timer (delegates to communication module)
   */
  stopGossipTimer(): void {
    this.communication.stopGossipTimer();
  }

  /**
   * Send an immediate gossip round to all alive members
   */
  async sendImmediateGossip(): Promise<void> {
    const aliveMembers = this.membership.getAliveMembers();
    if (aliveMembers.length > 1) {
      const targets = aliveMembers.filter(m => m.id !== this.localNodeId);
      await this.gossipStrategy.sendGossip(targets, this.recentUpdates.length > 0
        ? this.recentUpdates
        : [this.getLocalNodeInfo()]);
    }
  }

  // Public API methods
  getMembership(): Map<string, MembershipEntry> {
    return new Map(this.membership.getAllMembers().map((member: MembershipEntry) => [member.id, member]));
  }
  getMemberCount(): number { return this.membership.getAllMembers().length; }
  getNodeInfo(): NodeInfo {
    const members = this.membership.getAllMembers();
    const localMember = members.find((member: MembershipEntry) => member.id === this.localNodeId);
    if (!localMember) {
      return {
        id: this.localNodeId,
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 0,
        metadata: { address: 'localhost', port: 0 }
      };
    }
    return localMember;
  }
  getAliveMembers(): MembershipEntry[] { return this.membership.getAliveMembers(); }

  // Consistent Hashing API
  getNodeForKey(key: string): string | null { return this.routing.getNodeForKey(key); }
  getReplicaNodes(key: string, replicaCount = 3): string[] { return this.routing.getReplicaNodes(key, replicaCount); }
  getNodesForKey(key: string, options: Partial<import('../routing/ClusterRouting').RoutingOptions> = {
    strategy: 'CONSISTENT_HASH',
    replicationFactor: 3,
    preferLocalZone: false
  }): string[] { return this.routing.getNodesForKey(key, options); }

  /**
   * Increment local version (for reincarnation)
   */
  incrementVersion(): void {
    this.localVersion++;
    
    // Update local node in membership
    const updatedLocalInfo = this.getLocalNodeInfo();
    this.membership.addLocalNode(updatedLocalInfo);
    this.addToRecentUpdates(updatedLocalInfo);
  }

  // Membership Management
  markNodeSuspect(nodeId: string): boolean { return this.membership.markSuspect(nodeId); }
  markNodeDead(nodeId: string): boolean { return this.membership.markDead(nodeId); }
  pruneDeadNodes(maxAge = 30000): number { return this.membership.pruneDeadNodes(maxAge); }
  async leave(_timeout?: number): Promise<void> { return this.lifecycle.leave(); }

  // Cluster Health & Analytics
  getMetadata(): ClusterMetadata { return this.introspection.getMetadata(); }
  getClusterHealth(): ClusterHealth { return this.introspection.getClusterHealth(); }
  getTopology(): ClusterTopology { return this.introspection.getTopology(); }
  canHandleFailures(nodeCount: number): boolean { return this.quorum.canHandleFailures(nodeCount); }
  getIntrospection(): ClusterIntrospection { return this.introspection; }
  getTransport(): Transport { return this.transport; }

  // Advanced Cluster Operations
  async drainNode(nodeId: string, _timeout = 30000): Promise<boolean> {
    try {
      await this.lifecycle.drainNode(nodeId);
      return true;
       
    } catch (_error: unknown) {
      return false;
    }
  }

  rebalanceCluster(): void { this.lifecycle.rebalanceCluster(); }

  /**
   * Get cluster metadata summary (alternative method name)
   */
  getClusterMetadata(): ClusterMetadata {
    return this.introspection.getMetadata();
  }

  // Testing & Debugging API
  getFailureDetector(): FailureDetector { return this.failureDetector; }
  getKeyManager(): KeyManager { return this.keyManager; }

  // Security & Key Management API
  getPublicKey(): string { return this.security.getPublicKey(); }
  pinNodeCertificate(nodeId: string, publicKey: string): void { this.security.pinNodeCertificate(nodeId, publicKey); }
  unpinNodeCertificate(nodeId: string): boolean { return this.security.unpinNodeCertificate(nodeId); }
  getPinnedCertificates(): Map<string, string> { return this.security.getPinnedCertificates(); }
  verifyNodeMessage(message: string, signature: string, nodeId: string): boolean { return this.security.verifyNodeMessage(message, signature, nodeId); }

  // Quorum & Partition Handling
  hasQuorum(opts: QuorumOptions): boolean { return this.quorum.hasQuorum(opts); }
  runAntiEntropyCycle(): void { this.communication.runAntiEntropyCycle(); }
  detectPartition(): PartitionInfo | null { return this.quorum.detectPartition(); }
}
