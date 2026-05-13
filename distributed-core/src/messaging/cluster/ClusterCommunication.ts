import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { IClusterCommunication, CommunicationConfig, GossipTargetSelection } from './types';
import { IClusterManagerContext, IRequiresContext } from '../../cluster/core/IClusterManagerContext';
import { JoinMessage, GossipMessage, MembershipEntry } from '../../cluster/types';
import { Message, MessageType, NodeId } from '../../types';
import { shuffleArray } from '../../common/utils';
import { InMemoryAdapter } from '../../transport/adapters/InMemoryAdapter';

/**
 * ClusterCommunication manages gossip protocol and cluster join/leave operations
 * 
 * Responsibilities:
 * - Cluster joining via seed nodes
 * - Periodic gossip communication
 * - Message handling for JOIN/GOSSIP
 * - Anti-entropy synchronization
 * - Target selection for gossip rounds
 */
export class ClusterCommunication extends EventEmitter implements IClusterCommunication, IRequiresContext {
  private config: CommunicationConfig;
  private context?: IClusterManagerContext;
  private gossipTimer?: NodeJS.Timeout;
  private gossipTargetSelection: GossipTargetSelection;

  constructor(config?: Partial<CommunicationConfig>) {
    super();
    
    this.config = {
      gossipInterval: 1000,
      gossipFanout: 3,
      joinTimeout: 5000,
      antiEntropy: {
        enabled: true,
        interval: 30000,
        forceFullSync: false
      },
      retries: {
        maxAttempts: 3,
        backoffMs: 1000,
        maxBackoffMs: 5000
      },
      ...config
    };

    this.gossipTargetSelection = {
      strategy: 'random',
      maxTargets: this.config.gossipFanout,
      minTargets: 1
    };
  }

  /**
   * Set the cluster manager context for delegation
   */
  setContext(context: IClusterManagerContext): void {
    this.context = context;
  }

  /**
   * Join cluster via seed nodes
   */
  async joinCluster(): Promise<void> {
    if (!this.context) {
      throw new Error('ClusterCommunication requires context to be set');
    }

    const seedNodes = this.context.config.getSeedNodes();
    
    for (const seedNode of seedNodes) {
      if (seedNode !== this.context.localNodeId) {
        try {
          const localNodeInfo = this.context.getLocalNodeInfo();
          let joinData: JoinMessage = {
            type: 'JOIN',
            nodeInfo: localNodeInfo,
            isResponse: false
          };

          // Sign the join message
          joinData = this.context.keyManager.signClusterPayload(joinData);

          const transportMessage: Message = {
            id: `join-${Date.now()}-${randomUUID()}`,
            type: MessageType.JOIN,
            data: joinData,
            sender: { id: this.context.localNodeId, address: '', port: 0 },
            timestamp: Date.now()
          };
          
          // Create proper NodeId for the target
          let targetNodeId: NodeId;
          
          // Handle different seed node formats:
          // - For InMemoryAdapter: seed nodes are just node IDs (e.g., "node-0")
          // - For network adapters: seed nodes are "address:port" format
          if (this.context.transport instanceof InMemoryAdapter) {
            // For InMemoryAdapter, use the seed node as the node ID directly
            targetNodeId = { id: seedNode, address: 'localhost', port: 0 };
          } else {
            // Parse seed node address (format: "address:port" or just "address")
            const [address, portStr] = seedNode.includes(':') ? seedNode.split(':') : [seedNode, '8080'];
            const port = parseInt(portStr, 10);
            targetNodeId = { id: `seed-${address}-${port}`, address, port };
          }
          
          await this.context.transport.send(transportMessage, targetNodeId).catch((error: unknown) => {
            this.emit('communication-error', {
              error: error as Error,
              operation: 'join-cluster',
              target: seedNode
            });
          });
        } catch (error: unknown) {
          this.emit('communication-error', {
            error: error as Error,
            operation: 'join-cluster',
            target: seedNode
          });
        }
      }
    }
  }

  /**
   * Start the periodic gossip timer
   */
  startGossipTimer(): void {
    if (!this.context) {
      throw new Error('ClusterCommunication requires context to be set');
    }

    if (this.gossipTimer) {
      return; // Already started
    }

    this.gossipTimer = setInterval(async () => {
      try {
        const aliveMembers = this.context!.membership.getAliveMembers();

        if (aliveMembers.length > 1) {
          await this.sendPeriodicGossip(aliveMembers);
        } else {
          // Singleton — the initial joinCluster() at startup may have failed
          // (e.g., peers weren't listening yet under k8s rolling startup, or
          // transient connect refused). Without a re-attempt, the node would
          // stay alone forever: the periodic-gossip path only fires when
          // aliveMembers > 1, and `recentUpdates` is only populated by
          // inbound JOIN/GOSSIP handlers — so a node that never received
          // its first JOIN-RESPONSE never gossips and never recovers.
          //
          // Re-issue the join while alone. Swallow errors (joinCluster
          // already emits `communication-error` for each per-seed failure).
          //
          // Fix shipped 2026-05-13 from
          // live-video-streaming/.agent/DCORE-FLIP-FINDINGS-2026-05-12.md
          // defect 2c. See that file for the multi-pod k8s symptom.
          await this.joinCluster().catch(() => undefined);
        }
      } catch (error: unknown) {
        this.emit('communication-error', {
          error: error as Error,
          operation: 'periodic-gossip'
        });
      }
    }, this.config.gossipInterval);
    
    // Prevent timer from keeping process alive
    this.gossipTimer.unref();
  }

  /**
   * Stop the gossip timer
   */
  stopGossipTimer(): void {
    if (this.gossipTimer) {
      clearInterval(this.gossipTimer);
      this.gossipTimer = undefined;
    }
  }

  /**
   * Handle incoming transport messages
   */
  handleMessage(message: Message): void {
    if (!this.context) {
      return;
    }

    try {
      const clusterMessage = message.data as (JoinMessage | GossipMessage) & Record<string, unknown>;
      
      // Verify message signature if present
      if (this.hasSignature(clusterMessage)) {
        if (!this.context.keyManager.verifyClusterPayload(clusterMessage)) {
          this.emit('communication-error', {
            error: new Error('Invalid signature'),
            operation: 'message-verification',
            sender: message.sender.id
          });
          return;
        }
        
        // Check certificate pinning if enabled
        const signedBy = clusterMessage.signedBy;
        if (typeof signedBy === 'string' && !this.context.keyManager.verifyPinnedCertificate(message.sender.id, signedBy)) {
          this.emit('communication-error', {
            error: new Error('Certificate pinning failed'),
            operation: 'certificate-verification',
            sender: message.sender.id
          });
          return;
        }
      }
      
      // Record activity for failure detection
      this.context.failureDetector.recordNodeActivity(message.sender.id);
      
      switch (clusterMessage.type) {
        case 'JOIN':
          this.handleJoinMessage(clusterMessage, message.sender.id);
          break;
        case 'GOSSIP':
          this.handleGossipMessage(clusterMessage);
          break;
        default:
          break;
      }
    } catch (error: unknown) {
      this.emit('communication-error', {
        error: error as Error,
        operation: 'message-handling',
        sender: message.sender.id
      });
    }
  }

  /**
   * Handle JOIN messages
   */
  handleJoinMessage(joinMessage: JoinMessage, senderId: string): void {
    if (!this.context || senderId === this.context.localNodeId) {
      return;
    }

    // Topology validation (multi-AZ): drop unknown / missing-zone updates.
    if (this.context.validateIncomingMembership(joinMessage.nodeInfo)) {
      const updated = this.context.membership.updateNode(joinMessage.nodeInfo);
      if (updated) {
        this.context.addToRecentUpdates(joinMessage.nodeInfo);
      }
    }

    // Handle membership snapshot in response
    if (joinMessage.isResponse && joinMessage.membershipSnapshot) {
      for (const nodeInfo of joinMessage.membershipSnapshot) {
        if (!this.context.validateIncomingMembership(nodeInfo)) continue;
        const snapshotUpdated = this.context.membership.updateNode(nodeInfo);
        if (snapshotUpdated) {
          this.context.addToRecentUpdates(nodeInfo);
        }
      }
    }

    // Send response if this was initial join (not a response)
    if (!joinMessage.isResponse) {
      this.sendJoinResponse(senderId);
    }
  }

  /**
   * Send JOIN response with local info and membership snapshot
   */
  async sendJoinResponse(targetNodeId: string): Promise<void> {
    if (!this.context) {
      return;
    }

    try {
      const localNodeInfo = this.context.getLocalNodeInfo();
      const aliveMembers = this.context.membership.getAliveMembers();

      // Look up target node address from membership table
      const targetNode = aliveMembers.find(m => m.id === targetNodeId);
      if (!targetNode || !targetNode.metadata?.address) {
        this.emit('communication-error', {
          error: new Error('Target node not found in membership or missing address'),
          operation: 'join-response',
          target: targetNodeId
        });
        return;
      }

      let joinResponse: JoinMessage = {
        type: 'JOIN',
        nodeInfo: localNodeInfo,
        isResponse: true,
        membershipSnapshot: aliveMembers.slice(0, 10) // Limit snapshot size
      };

      // Sign the join response
      joinResponse = this.context.keyManager.signClusterPayload(joinResponse);

      const transportMessage: Message = {
        id: `join-response-${Date.now()}-${randomUUID()}`,
        type: MessageType.JOIN,
        data: joinResponse,
        sender: { id: this.context.localNodeId, address: '', port: 0 },
        timestamp: Date.now()
      };

      await this.context.transport.send(transportMessage, {
        id: targetNodeId,
        address: targetNode.metadata.address,
        port: targetNode.metadata.port || 0
      }).catch((error: unknown) => {
        this.emit('communication-error', {
          error: error as Error,
          operation: 'join-response',
          target: targetNodeId
        });
      });
    } catch (error: unknown) {
      this.emit('communication-error', {
        error: error as Error,
        operation: 'join-response',
        target: targetNodeId
      });
    }
  }

  /**
   * Handle GOSSIP messages
   */
  handleGossipMessage(gossipMessage: GossipMessage): void {
    if (!this.context) {
      return;
    }

    this.emit('gossip-received', gossipMessage);

    // Handle single node info
    if (gossipMessage.nodeInfo) {
      if (this.context.validateIncomingMembership(gossipMessage.nodeInfo)) {
        const updated = this.context.membership.updateNode(gossipMessage.nodeInfo);
        if (updated) {
          this.context.addToRecentUpdates(gossipMessage.nodeInfo);
        }
      }
    }

    // Handle membership diff
    if (gossipMessage.membershipDiff) {
      for (const nodeInfo of gossipMessage.membershipDiff) {
        if (!this.context.validateIncomingMembership(nodeInfo)) continue;
        const updated = this.context.membership.updateNode(nodeInfo);
        if (updated) {
          this.context.addToRecentUpdates(nodeInfo);
        }
      }
    }
  }

  /**
   * Send periodic gossip to selected targets
   */
  private async sendPeriodicGossip(aliveMembers: MembershipEntry[]): Promise<void> {
    if (!this.context) {
      return;
    }

    // Don't gossip to ourselves or if no recent updates
    const targets = aliveMembers.filter(member => member.id !== this.context!.localNodeId);
    if (targets.length === 0 || this.context.recentUpdates.length === 0) {
      return;
    }

    // Select gossip targets based on strategy
    const selectedTargets = this.selectGossipTargets(targets, this.config.gossipFanout);
    
    for (const target of selectedTargets) {
      try {
        const gossipMessage: GossipMessage = {
          type: 'GOSSIP',
          membershipDiff: [...this.context.recentUpdates] // Copy recent updates
        };

        const transportMessage: Message = {
          id: `gossip-${Date.now()}-${randomUUID()}`,
          type: MessageType.GOSSIP,
          data: gossipMessage,
          sender: { id: this.context.localNodeId, address: '', port: 0 },
          timestamp: Date.now()
        };

        await this.context.transport.send(transportMessage, {
          id: target.id,
          address: target.metadata?.address || '',
          port: target.metadata?.port || 0
        }).catch((error: unknown) => {
          this.emit('communication-error', {
            error: error as Error,
            operation: 'periodic-gossip',
            target: target.id
          });
        });
      } catch (error: unknown) {
        this.emit('communication-error', {
          error: error as Error,
          operation: 'periodic-gossip',
          target: target.id
        });
      }
    }

    // Clear recent updates after gossiping (need to use a method since it's readonly)
    if (this.context.recentUpdates.length > 0) {
      this.context.recentUpdates.splice(0, this.context.recentUpdates.length);
    }
  }

  /**
   * Check if a cluster message has a signature
   */
  private hasSignature(message: unknown): boolean {
    const m = message as Record<string, unknown>;
    return !!(m.signature && m.signedBy);
  }

  /**
   * Select gossip targets based on configured strategy
   */
  private selectGossipTargets(nodes: MembershipEntry[], count: number): MembershipEntry[] {
    const strategy = this.gossipTargetSelection.strategy;
    const maxTargets = Math.min(count, this.gossipTargetSelection.maxTargets);
    const minTargets = this.gossipTargetSelection.minTargets;
    
    if (nodes.length <= minTargets) {
      return nodes;
    }

    switch (strategy) {
      case 'random':
        return this.selectRandomTargets(nodes, maxTargets);
      case 'preferential':
        return this.selectPreferentialTargets(nodes, maxTargets);
      case 'zone-aware':
        return this.selectZoneAwareTargets(nodes, maxTargets);
      case 'load-balanced':
        return this.selectLoadBalancedTargets(nodes, maxTargets);
      default:
        return this.selectRandomTargets(nodes, maxTargets);
    }
  }

  /**
   * Select random gossip targets
   */
  private selectRandomTargets(nodes: MembershipEntry[], count: number): MembershipEntry[] {
    const shuffled = shuffleArray([...nodes]);
    return shuffled.slice(0, count);
  }

  /**
   * Select preferential gossip targets (prefer newer nodes)
   */
  private selectPreferentialTargets(nodes: MembershipEntry[], count: number): MembershipEntry[] {
    const sorted = [...nodes].sort((a, b) => b.lastSeen - a.lastSeen);
    return sorted.slice(0, count);
  }

  /**
   * Select zone-aware gossip targets.
   * Prefers nodes in the same availability zone as the local node, then fills
   * any remaining slots with nodes from other zones (cross-zone).
   */
  private selectZoneAwareTargets(nodes: MembershipEntry[], count: number): MembershipEntry[] {
    if (!this.context) {
      return this.selectRandomTargets(nodes, count);
    }

    const localZone = this.context.getLocalNodeInfo().metadata?.zone;

    if (!localZone) {
      // No zone info on local node — fall back to random
      return this.selectRandomTargets(nodes, count);
    }

    const sameZone = nodes.filter(n => n.metadata?.zone === localZone);
    const crossZone = nodes.filter(n => n.metadata?.zone !== localZone);

    // Shuffle both pools independently
    const shuffledSame = shuffleArray([...sameZone]);
    const shuffledCross = shuffleArray([...crossZone]);

    const selected: MembershipEntry[] = [];

    // Fill from same-zone first, then cross-zone
    for (const node of shuffledSame) {
      if (selected.length >= count) break;
      selected.push(node);
    }
    for (const node of shuffledCross) {
      if (selected.length >= count) break;
      selected.push(node);
    }

    return selected;
  }

  /**
   * Select load-balanced gossip targets.
   * Prefers nodes with fewer active connections reported by the transport layer.
   * Nodes not present in the connected-node list are treated as having zero connections.
   */
  private selectLoadBalancedTargets(nodes: MembershipEntry[], count: number): MembershipEntry[] {
    if (!this.context) {
      return this.selectRandomTargets(nodes, count);
    }

    const connectedNodes = this.context.transport.getConnectedNodes();
    const connectionCounts = new Map<string, number>();

    // Count how many times each node ID appears in the connected-nodes list
    for (const nodeId of connectedNodes) {
      connectionCounts.set(nodeId.id, (connectionCounts.get(nodeId.id) ?? 0) + 1);
    }

    // Sort by ascending connection count, breaking ties with a small random jitter
    const sorted = [...nodes].sort((a, b) => {
      const diff = (connectionCounts.get(a.id) ?? 0) - (connectionCounts.get(b.id) ?? 0);
      return diff !== 0 ? diff : Math.random() - 0.5;
    });

    return sorted.slice(0, count);
  }

  /**
   * Run anti-entropy cycle to resolve membership inconsistencies
   */
  runAntiEntropyCycle(): void {
    if (!this.context || !this.config.antiEntropy.enabled) {
      return;
    }

    // Force full membership sync with random subset of nodes
    const aliveMembers = this.context.membership.getAliveMembers();
    const targets = this.selectRandomTargets(aliveMembers, Math.min(3, aliveMembers.length));
    
    for (const target of targets) {
      if (target.id !== this.context.localNodeId) {
        this.requestFullMembershipSync(target.id);
      }
    }
  }

  /**
   * Request full membership synchronization from a target node
   */
  private async requestFullMembershipSync(targetNodeId: string): Promise<void> {
    if (!this.context) {
      return;
    }

    try {
      const _localNodeInfo = this.context.getLocalNodeInfo();
      const allMembers = this.context.membership.getAllMembers();
      
      const syncMessage: GossipMessage = {
        type: 'GOSSIP',
        membershipDiff: allMembers,
        isFullSync: true
      };

      const transportMessage: Message = {
        id: `anti-entropy-${Date.now()}-${randomUUID()}`,
        type: MessageType.GOSSIP,
        data: syncMessage,
        sender: { id: this.context.localNodeId, address: '', port: 0 },
        timestamp: Date.now()
      };

      await this.context.transport.send(transportMessage, { id: targetNodeId, address: '', port: 0 });
    } catch (error: unknown) {
      this.emit('communication-error', {
        error: error as Error,
        operation: 'anti-entropy',
        target: targetNodeId
      });
    }
  }

  /**
   * Get current communication configuration
   */
  getConfig(): CommunicationConfig {
    return { ...this.config };
  }

  /**
   * Update communication configuration
   */
  updateConfig(newConfig: Partial<CommunicationConfig>): void {
    this.config = { ...this.config, ...newConfig };
    
    // Update gossip target selection if fanout changed
    this.gossipTargetSelection.maxTargets = this.config.gossipFanout;
  }

  /**
   * Update gossip target selection strategy
   */
  updateGossipStrategy(selection: Partial<GossipTargetSelection>): void {
    this.gossipTargetSelection = { ...this.gossipTargetSelection, ...selection };
  }

  /**
   * Get gossip timer status
   */
  isGossipTimerRunning(): boolean {
    return this.gossipTimer !== undefined;
  }
}
