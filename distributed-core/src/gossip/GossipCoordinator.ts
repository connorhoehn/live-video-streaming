import { EventEmitter } from 'events';
import {
  IClusterCoordinator,
  ClusterView,
  RangeId,
  RingId,
  RangeLease,
  NodeStatus,
} from '../coordinators/types';
import { ClusterManager } from '../cluster/ClusterManager';
import { BootstrapConfig } from '../config/BootstrapConfig';
import { InMemoryAdapter } from '../transport/adapters/InMemoryAdapter';
import { NodeInfo } from '../types';
import { NodeId } from '../types';

/**
 * Gossip-based coordinator that uses the existing cluster infrastructure
 * for eventually consistent range coordination across nodes.
 */
export class GossipCoordinator extends EventEmitter implements IClusterCoordinator {
  private nodeId!: string;
  private ringId!: RingId;
  private clusterManager!: ClusterManager;
  private transport!: InMemoryAdapter;
  private ownedRanges = new Set<RangeId>();
  private leases = new Map<RangeId, RangeLease>();
  private started = false;
  private leaseRenewalInterval?: NodeJS.Timeout;
  
  // Configuration
  private config = {
    leaseTimeoutMs: 30000,
    leaseRenewalIntervalMs: 10000,
    maxRangesPerNode: 10,
    gossipInterval: 5000,
    enableLogging: true
  };

  async initialize(nodeId: string, ringId: RingId, config?: Record<string, unknown>): Promise<void> {
    this.nodeId = nodeId;
    this.ringId = ringId;
    
    if (config) {
      this.config = { ...this.config, ...config };
    }

    // Create transport layer (using in-memory for now, can be configured)
    this.transport = new InMemoryAdapter({ id: nodeId } as NodeId);

    this.emit('log', { message: `initialized for node ${nodeId} in ring ${ringId}` });
  }

  async joinCluster(seedNodes: string[]): Promise<void> {
    this.emit('log', { message: `node ${this.nodeId} joining cluster via gossip`, seeds: seedNodes });
    
    // Create bootstrap config with seed nodes
    const bootstrapConfig = BootstrapConfig.create({
      seedNodes: seedNodes,
      gossipInterval: this.config.gossipInterval,
      enableLogging: this.config.enableLogging,
      joinTimeout: 10000
    });

    // Initialize cluster manager with ring-specific metadata
    this.clusterManager = new ClusterManager(
      this.nodeId,
      this.transport,
      bootstrapConfig,
      100, // virtualNodesPerNode
      { 
        role: 'range-coordinator',
        tags: { 
          coordinator: 'gossip',
          ringId: this.ringId
        }
      }
    );

    // Listen for cluster events
    this.setupEventListeners();
    
    // Start cluster manager
    await this.clusterManager.start();
    
    // Wait for initial membership sync
    await this.waitForMembership();
    
    this.emit('node-joined', this.nodeId);
  }

  async leaveCluster(): Promise<void> {
    this.emit('log', { message: `node ${this.nodeId} leaving cluster` });
    
    // Release all owned ranges
    const ranges = Array.from(this.ownedRanges);
    for (const rangeId of ranges) {
      await this.releaseLease(rangeId);
    }

    // Stop cluster manager
    await this.clusterManager.stop();
    
    this.emit('node-left', this.nodeId);
  }

  async acquireLease(rangeId: RangeId): Promise<boolean> {
    this.emit('log', { message: `attempting to acquire lease for range ${rangeId}` });
    
    // Get current cluster view to check for conflicts
    const clusterView = await this.getClusterView();
    const existingLease = clusterView.leases.get(rangeId);
    const now = Date.now();

    // Check if lease exists and is still valid
    if (existingLease && existingLease.expiresAt > now) {
      if (existingLease.nodeId === this.nodeId) {
        this.emit('log', { message: `already own lease for range ${rangeId}` });
        return true;
      } else {
        // Check if the owning node is still alive
        const ownerNode = clusterView.nodes.get(existingLease.nodeId);
        if (ownerNode && ownerNode.isAlive) {
          this.emit('log', { message: `range ${rangeId} is owned by alive node ${existingLease.nodeId}` });
          this.emit('lease-conflict', rangeId, existingLease.nodeId);
          return false;
        } else {
          this.emit('log', { message: `previous owner ${existingLease.nodeId} is dead, acquiring range ${rangeId}` });
        }
      }
    }

    // Check if we're at the max range limit
    if (this.ownedRanges.size >= this.config.maxRangesPerNode) {
      this.emit('log', { message: `cannot acquire range ${rangeId}: at max capacity (${this.config.maxRangesPerNode})` });
      return false;
    }

    // Create new lease
    const lease: RangeLease = {
      rangeId,
      nodeId: this.nodeId,
      acquiredAt: now,
      expiresAt: now + this.config.leaseTimeoutMs,
      version: existingLease ? existingLease.version + 1 : 1
    };

    // Store lease locally and gossip it
    this.leases.set(rangeId, lease);
    this.ownedRanges.add(rangeId);
    
    // Broadcast lease acquisition via gossip
    await this.broadcastLeaseUpdate(lease);
    
    this.emit('log', { message: `successfully acquired lease for range ${rangeId}` });
    this.emit('range-acquired', rangeId);
    return true;
  }

  async releaseLease(rangeId: RangeId): Promise<void> {
    this.emit('log', { message: `releasing lease for range ${rangeId}` });
    
    const lease = this.leases.get(rangeId);
    if (lease && lease.nodeId === this.nodeId) {
      // Mark lease as released
      lease.expiresAt = Date.now() - 1;
      
      // Broadcast lease release
      await this.broadcastLeaseUpdate(lease);
      
      // Clean up locally
      this.leases.delete(rangeId);
      this.ownedRanges.delete(rangeId);
      
      this.emit('range-released', rangeId);
      this.emit('log', { message: `released lease for range ${rangeId}` });
    } else {
      this.emit('log', { message: `cannot release range ${rangeId}: not owned by this node` });
    }
  }

  async getClusterView(): Promise<ClusterView> {
    const membership = this.clusterManager.getMembership();
    const nodes = new Map<string, NodeStatus>();
    
    // Convert membership entries to node status
    for (const [nodeId, entry] of membership) {
      nodes.set(nodeId, {
        nodeId,
        lastSeen: entry.lastSeen,
        metadata: entry.metadata || {},
        isAlive: entry.status === 'ALIVE'
      });
    }

    // Merge lease information from all nodes
    // In a real gossip implementation, this would be collected from gossip messages
    const allLeases = new Map(this.leases);

    return {
      nodes,
      leases: allLeases,
      ringId: this.ringId,
      version: Date.now(),
      lastUpdated: Date.now()
    };
  }

  async getOwnedRanges(): Promise<RangeId[]> {
    return Array.from(this.ownedRanges);
  }

  async ownsRange(rangeId: RangeId): Promise<boolean> {
    return this.ownedRanges.has(rangeId);
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    this.emit('log', { message: `starting GossipCoordinator for node ${this.nodeId}` });
    this.started = true;

    // Start lease renewal
    this.leaseRenewalInterval = setInterval(() => {
      this.renewLeases();
    }, this.config.leaseRenewalIntervalMs);
    this.leaseRenewalInterval.unref(); // Prevent Jest hanging
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }

    this.emit('log', { message: `stopping GossipCoordinator for node ${this.nodeId}` });
    this.started = false;

    if (this.leaseRenewalInterval) {
      clearInterval(this.leaseRenewalInterval);
      this.leaseRenewalInterval = undefined;
    }

    await this.leaveCluster();
  }

  private setupEventListeners(): void {
    this.clusterManager.on('member-joined', (nodeInfo: NodeInfo) => {
      this.emit('log', { message: `node joined cluster: ${nodeInfo.id}` });
      this.emit('node-joined', nodeInfo.id);
    });

    this.clusterManager.on('member-left', (nodeId: string) => {
      this.emit('log', { message: `node left cluster: ${nodeId}` });
      this.emit('node-left', nodeId);

      // Check if we need to take over any ranges from the departed node
      this.handleNodeDeparture(nodeId);
    });

    this.clusterManager.on('membership-updated', () => {
      this.emit('topology-changed', {} as ClusterView); // Will be populated by getClusterView()
    });
  }

  private async waitForMembership(): Promise<void> {
    // Wait a bit for initial gossip to propagate
    await new Promise(resolve => {
      const timer = setTimeout(resolve, this.config.gossipInterval * 2);
      timer.unref(); // Prevent Jest hanging
    });
  }

  private async broadcastLeaseUpdate(lease: RangeLease): Promise<void> {
    // In a real implementation, this would send lease information via gossip
    // For now, we'll simulate by logging
    this.emit('log', { message: `broadcasting lease update for range ${lease.rangeId}` });
    
    // The actual gossip broadcasting would happen through the cluster manager
    // by extending the gossip message format to include lease information
  }

  private renewLeases(): void {
    const now = Date.now();
    
    for (const rangeId of this.ownedRanges) {
      const lease = this.leases.get(rangeId);
      if (lease && lease.nodeId === this.nodeId) {
        // Renew the lease
        lease.expiresAt = now + this.config.leaseTimeoutMs;
        this.emit('log', { message: `renewed lease for range ${rangeId}` });
        
        // Broadcast renewal
        this.broadcastLeaseUpdate(lease);
      }
    }
  }

  private async handleNodeDeparture(departedNodeId: string): Promise<void> {
    // Check if the departed node owned any ranges that we should take over
    // This is a simplified approach - in practice, you'd want more sophisticated
    // rebalancing logic
    this.emit('log', { message: `checking for orphaned ranges from departed node ${departedNodeId}` });
    
    // This would typically involve consulting the ring topology and
    // determining which node should take over responsibility
  }
}
