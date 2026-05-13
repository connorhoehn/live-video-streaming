import type { EntityUpdate, EntitySnapshot } from '../entity/types';

export type RaftNodeRole = 'follower' | 'candidate' | 'leader';

export interface RaftLogEntry<TCommand = RaftCommand> {
  index: number;   // 1-based (Raft convention)
  term: number;
  command: TCommand;
}

/**
 * Built-in Raft commands that every state machine must understand.
 * `RaftStateMachineBase` handles these automatically.
 */
export type RaftBuiltinCommand =
  | { type: 'config-change'; config: RaftClusterConfig }
  | { type: 'noop' };

/**
 * The default user-level command type — entity updates. Apps wanting
 * typed state machines (e.g., counters, queues) should define their own
 * union and pass it as the `RaftCommand` / `RaftLogEntry` generic
 * parameter.
 */
export type EntityCommand = { type: 'entity-update'; update: EntityUpdate };

/**
 * Generic Raft command. The default specialisation preserves the
 * pre-F1 shape so existing code that imports `RaftCommand` without a
 * type parameter keeps compiling.
 */
export type RaftCommand<TUserCommand = EntityCommand> =
  | RaftBuiltinCommand
  | TUserCommand;

export interface RaftPersistentState {
  currentTerm: number;
  votedFor: string | null;
}

export interface RaftVolatileState {
  commitIndex: number;
  lastApplied: number;
}

export interface RaftLeaderVolatileState {
  nextIndex: Map<string, number>;
  matchIndex: Map<string, number>;
}

export interface RaftClusterConfig {
  members: string[];
  jointMembers?: string[];  // Present only during joint consensus
}

export interface RaftTimerConfig {
  electionTimeoutMinMs: number;   // Default: 150
  electionTimeoutMaxMs: number;   // Default: 300
  heartbeatIntervalMs: number;    // Default: 50
}

/**
 * Per-peer Raft replication policy used in multi-AZ deployments.
 *
 * When a {@link RaftConfig.replication} policy is provided AND a
 * `ZoneTopology` is wired into the {@link RaftNode}, the
 * {@link ReplicationManager} splits replication into two cadences:
 *
 *   - Intra-zone peers: faster heartbeats, smaller AppendEntries batches
 *   - Cross-zone peers: slower heartbeats, larger AppendEntries batches
 *
 * The goal is to reduce cross-AZ chatter without compromising
 * consensus correctness. CheckQuorum semantics are unchanged: contact
 * with a majority of configured peers (across both timers) is still
 * required to retain leadership.
 *
 * If this field is omitted OR no `ZoneTopology` is wired, replication
 * falls back to a single uniform timer (existing behavior).
 */
export interface ZoneReplicationPolicy {
  /** Heartbeat interval for peers in the same zone as this node. */
  intraZoneHeartbeatMs: number;
  /** Heartbeat interval for peers in a different zone. */
  crossZoneHeartbeatMs: number;
  /** AppendEntries batch size for intra-zone peers. */
  intraZoneBatchSize: number;
  /** AppendEntries batch size for cross-zone peers. */
  crossZoneBatchSize: number;
}

export interface RaftConfig {
  timerConfig: RaftTimerConfig;
  snapshotThreshold: number;      // Default: 10000
  maxBatchSize: number;           // Default: 100
  preVoteEnabled: boolean;        // Default: true
  leaseReadEnabled: boolean;      // Default: true
  dataDir: string;
  maxClockDriftMs: number;        // Default: 50
  staleReadsAllowed: boolean;     // Default: false
  proposalTimeoutMs: number;      // Default: 5000
  /**
   * Optional zone-aware replication policy. When set AND a
   * `ZoneTopology` is wired into the `RaftNode`, the
   * `ReplicationManager` uses per-peer policies derived from the
   * topology. When unset, behavior matches existing uniform replication
   * (single heartbeat interval, single batch size).
   */
  replication?: ZoneReplicationPolicy;
  /**
   * Optional Raft group identifier (F2). When omitted, defaults to
   * `'default'` — preserving single-Raft semantics. When the
   * {@link MultiRaftCoordinator} hosts multiple Raft groups on a single
   * node, every group gets a unique `groupId` and the
   * {@link RaftRpcRouter} multiplexes inbound RPCs by this field.
   *
   * The wire-format change (adding `groupId` to RPC types) is the
   * responsibility of phase F2b; F2a only carries the identifier
   * through the construction surface.
   */
  groupId?: string;
  /**
   * Optional MetricsRegistry for Raft observability. When provided,
   * RaftNode emits counters/gauges/histograms for proposals, elections,
   * replication, and snapshots. When omitted, no metrics overhead.
   */
  metrics?: import('../../monitoring/metrics/MetricsRegistry').MetricsRegistry;
  /**
   * Optional signer for Raft RPC payload authentication. When provided,
   * the {@link RaftRpcRouter} signs all outbound RPCs and verifies all
   * inbound RPCs using this signer. Both `KeyManager` and
   * `RotatingKeyManager` satisfy the duck-typed {@link RaftRpcSigner}
   * interface. When omitted, RPCs are unsigned (backwards-compat).
   */
  signer?: import('./rpc/RaftRpcRouter').RaftRpcSigner;
  /**
   * Optional consumer-supplied state machine. When provided via
   * `Cluster.create({ registry: { type: 'raft', raftConfig: { stateMachine: … } } })`,
   * the facade uses this state machine inside the underlying `RaftNode`
   * instead of constructing the default `EntityStateMachine`. Must
   * implement {@link IRaftStateMachine}; subclassing
   * {@link RaftStateMachineBase} is the recommended path.
   *
   * Added in v0.10.0 — closes the gap where consumers writing custom
   * Raft state machines (e.g. domain-specific command applies)
   * couldn't reach the apply path through `Cluster.create()` and had to
   * bypass the facade entirely (techdebt 5.1 from the gateway
   * integration review).
   */
  stateMachine?: import('./state/IRaftStateMachine').IRaftStateMachine;
  /**
   * Optional explicit Raft cluster member list (node IDs). When provided,
   * overrides the default behavior of deriving members from transport
   * seedNodes. Required for multi-node Raft clusters where seedNodes
   * contains transport addresses but Raft needs node IDs for voting.
   *
   * Example for 3-node cluster:
   * ```typescript
   * clusterMembers: ['node-0', 'node-1', 'node-2']
   * ```
   *
   * Single-node clusters can omit this (defaults to empty array, meaning
   * only self is in the cluster). Multi-node clusters should list ALL
   * participating node IDs including self.
   *
   * Added in v0.14.2 — fixes hub#1106 / message-queue handoff #254.
   */
  clusterMembers?: string[];
}

export interface RaftSnapshot<TState = EntitySnapshot> {
  lastIncludedIndex: number;
  lastIncludedTerm: number;
  state: TState;
  clusterConfig: RaftClusterConfig;
  sessions: Record<string, ClientSession>;
}

export interface ClientSession {
  sessionId: string;
  lastSequenceNumber: number;
  lastResponse: unknown;
}

export interface PendingProposal {
  index: number;
  term: number;
  resolve: (result: { index: number; result: unknown }) => void;
  reject: (error: Error) => void;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
}

export const DEFAULT_RAFT_TIMER_CONFIG: RaftTimerConfig = {
  electionTimeoutMinMs: 150,
  electionTimeoutMaxMs: 300,
  heartbeatIntervalMs: 50,
};

/**
 * Default zone-aware replication policy. Tuned for the canonical 3+3+3
 * production topology: intra-zone peers get fast heartbeats with modest
 * batches; cross-zone peers get slower heartbeats with larger batches
 * so per-message bandwidth dominates per-message overhead on the
 * expensive link.
 */
export const DEFAULT_ZONE_REPLICATION: ZoneReplicationPolicy = {
  intraZoneHeartbeatMs: 50,
  crossZoneHeartbeatMs: 100,
  intraZoneBatchSize: 100,
  crossZoneBatchSize: 250,
};

export const DEFAULT_RAFT_CONFIG: Omit<RaftConfig, 'dataDir'> = {
  timerConfig: DEFAULT_RAFT_TIMER_CONFIG,
  snapshotThreshold: 10000,
  maxBatchSize: 100,
  preVoteEnabled: true,
  leaseReadEnabled: true,
  maxClockDriftMs: 50,
  staleReadsAllowed: false,
  proposalTimeoutMs: 5000,
};
