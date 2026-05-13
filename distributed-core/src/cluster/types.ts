/**
 * cluster/types.ts
 *
 * v0.3.6 — added the {@link ClusterSnapshot} family of types for the new
 * `Cluster.snapshot()` postmortem aggregator (audit M5). NOTE: these are
 * exported from this module but are NOT yet wired into `src/index.ts`; the
 * `Cluster` facade re-exports them through its public API. Add them to the
 * top-level barrel in v0.4.0 once the consumer surface is finalized.
 */

export type NodeStatus = 'ALIVE' | 'SUSPECT' | 'DEAD' | 'LEAVING' | 'DRAINING';

export interface NodeInfo {
  id: string;
  status: NodeStatus;
  lastSeen: number;
  version: number;
  /**
   * First-class availability zone for multi-AZ deployments. Optional
   * for backwards compatibility with single-AZ clusters and pre-multi-AZ
   * gossip messages. When present, takes precedence over `metadata.zone`.
   *
   * Stamped by ClusterManager on outbound membership records when
   * `BootstrapConfig.topology.localZone` is configured.
   */
  zone?: string;
  metadata?: {
    address?: string;
    port?: number;
    role?: string;
    region?: string;
    zone?: string;
    tags?: Record<string, string>;
  };
}

export interface MembershipEntry extends NodeInfo {
  // Additional local tracking fields
  lastUpdated: number;
  suspectTimeout?: number;
}

export interface JoinMessage {
  type: 'JOIN';
  nodeInfo: NodeInfo;
  isResponse: boolean;
  membershipSnapshot?: NodeInfo[];
}

export interface GossipMessage {
  type: 'GOSSIP';
  nodeInfo?: NodeInfo;
  membershipDiff?: NodeInfo[];
  isFullSync?: boolean;
}

export interface LeaveMessage {
  type: 'LEAVE';
  nodeInfo: NodeInfo;
  reason?: string;
}

export type ClusterMessage = JoinMessage | GossipMessage | LeaveMessage;

export interface ClusterEvents {
  'member-joined': [NodeInfo];
  'member-left': [string];
  'member-updated': [NodeInfo];
  'membership-updated': [Map<string, MembershipEntry>];
  'started': [];
  'stopped': [];
  'gossip-received': [GossipMessage];
}

/**
 * Distribution strategy for key routing
 */
export type DistributionStrategy = 
  | { type: 'replicas'; count: number }
  | { type: 'zones'; zones: string[]; count: number }
  | { type: 'primary' }
  | { type: 'all' };

/**
 * Cluster health metrics
 */
export interface ClusterHealth {
  totalNodes: number;
  aliveNodes: number;
  suspectNodes: number;
  deadNodes: number;
  healthRatio: number;
  isHealthy: boolean;
  ringCoverage: number;
  partitionCount: number;
}

/**
 * Cluster topology information
 */
export interface ClusterTopology {
  totalAliveNodes: number;
  rings: { nodeId: string; virtualNodes: number }[];
  zones: Record<string, number>;
  regions: Record<string, number>;
  averageLoadBalance: number;
  replicationFactor: number;
}

/**
 * Cluster metadata summary
 */
export interface ClusterMetadata {
  nodeCount: number;
  clusterId: string;
  version: number;
  roles: string[];
  tags: Record<string, string[]>;
  created: number;
}

/**
 * Options for quorum checking
 */
export interface QuorumOptions {
  service?: string;
  requiredRegionCount?: number;
  minNodeCount?: number;
}

/**
 * Partition detection information
 */
export interface PartitionInfo {
  isPartitioned: boolean;
  visibleNodes: number;
  totalNodes: number;
  partitionRatio: number;
  timestamp: number;
  partitionType?: 'zone-based' | 'network-split' | 'unknown';
}

// ---------------------------------------------------------------------------
// ClusterSnapshot — postmortem aggregator (M5, v0.3.6)
// ---------------------------------------------------------------------------

/**
 * Single ownership entry surfaced from a registry / router.
 */
export interface ClusterSnapshotOwnershipEntry {
  resourceId: string;
  ownerNodeId: string;
}

/**
 * Single lock entry surfaced best-effort from the lock manager.
 */
export interface ClusterSnapshotLockEntry {
  lockId: string;
  ownerNodeId: string;
  expiresAt: number;
}

/**
 * Single in-flight rebalance entry surfaced best-effort from RebalanceManager.
 */
export interface ClusterSnapshotInflightRebalance {
  reason: string;
  startedAt: number;
}

/**
 * WAL position summary surfaced best-effort from a WAL coordinator.
 */
export interface ClusterSnapshotWalPosition {
  lastLSN: number;
  segments: number;
}

/**
 * Aggregated postmortem snapshot of cluster-facing state. Returned by
 * {@link Cluster.snapshot}. Every field degrades gracefully — empty arrays /
 * `null` when the relevant primitive isn't wired into this `Cluster` instance.
 *
 * The shape is intentionally a flat, JSON-friendly POJO so consumers can dump
 * it to a log line, a debug endpoint, or a postmortem report without further
 * processing. Reading the snapshot does not mutate any underlying state.
 */
export interface ClusterSnapshot {
  timestamp: number;
  nodeId: string;
  membership: MembershipEntry[];
  ownership: ClusterSnapshotOwnershipEntry[];
  locks: ClusterSnapshotLockEntry[];
  inflightRebalances: ClusterSnapshotInflightRebalance[];
  walPosition: ClusterSnapshotWalPosition | null;
  metrics: import('../monitoring/metrics/MetricsRegistry').RegistrySnapshot | null;
}
