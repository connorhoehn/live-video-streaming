// Main entry point for distributed-core library

// Types
export * from './types';

// Cluster Framework (New Range-based Coordination)
//
// F6 narrowing (v0.14): consolidated aliases. `FrameworkRangeHandler` and
// `FrameworkClusterMessage` are replaced by the canonical un-prefixed
// names `RangeHandler` and `ClusterMessage`. The `Framework`-prefixed
// aliases were never consumed by gateway and existed only to disambiguate
// a collision that no longer applies.
export {
  createClusterNode,
  createRangeHandler,
  RangeCoordinator,
  type ClusterNodeConfig,
  type RangeHandler,
  type ClusterMessage,
  type ClusterInfo,
  type RangeId,
  type RingId,
  type CoordinatorType,
  type TransportType
} from './coordinators';

// Cluster modules
export * from './cluster/ClusterManager';
export * from './cluster/membership/MembershipTable';
export { Cluster } from './cluster/Cluster';
export type {
  ClusterConfig,
  ClusterTransportConfig,
  ClusterPubSubConfig,
  RegistryConfig,
  ClusterFailureDetectionConfig,
  ClusterAutoReclaimConfig,
  ClusterLocksConfig,
  Logger,
} from './cluster/Cluster';
// `PubSubConfig` from gateway/pubsub/types.ts (the runtime-tunables type)
// remains the canonical `PubSubConfig` at the package root, exported via the
// `./gateway` wildcard below. The cluster-facade variant is now exposed as
// `ClusterPubSubConfig` (above). The legacy `PubSubConfig` alias on
// `./cluster/Cluster` is `@deprecated` and reachable via deep import only —
// removed in v0.11.0.
export * from './gossip/GossipStrategy';
export * from './monitoring/FailureDetector';
export * from './config/BootstrapConfig';

// Enhanced Observability
export * from './cluster/introspection/ClusterIntrospection';
export * from './cluster/aggregation/StateAggregator';
export * from './cluster/observability/ObservabilityManager';
export type {
  PerformanceMetrics,
  LogicalService,
  ClusterState
} from './cluster/introspection/ClusterIntrospection';
export type {
  AggregatedClusterState,
  PartitionInfo,
  StateAggregatorConfig
} from './cluster/aggregation/StateAggregator';
export type {
  ClusterDashboard,
  TopologyQuery,
  ClusterScalingAnalysis,
  ResourcePlacementRecommendation
} from './cluster/observability/ObservabilityManager';

// Generic Resource System
export * from './cluster/resources/ResourceRegistry';
export * from './cluster/resources/ResourceTypeRegistry';
export * from './cluster/resources/types';
export * from './cluster/topology/ResourceTopologyManager';
export { RebalanceManager } from './cluster/topology/RebalanceManager';
export type {
  RebalanceManagerConfig,
  RebalanceReason,
  OwnershipChangePayload,
} from './cluster/topology/RebalanceManager';
// Multi-AZ topology — added in P1 of the multi-AZ rollout. Single-AZ
// deployments still work without configuring `topology` on
// `BootstrapConfig`; ZoneTopology defaults to a single 'default' zone.
export { ZoneTopology } from './cluster/topology/ZoneTopology';
export type { ZoneState, ZoneTopologyEvents } from './cluster/topology/ZoneTopology';
export type { TopologyConfig } from './config/BootstrapConfig';

// Front Door — high-level factories (createCluster, createNode, createAgent)
// and their handles. Reachable from the package root for convenience; also
// available via the './frontdoor' subpath for narrower imports.
export {
  createNode,
  createCluster,
  createAgent,
  NodeHandle,
  ClusterHandle,
  AgentHandle,
  DEFAULT_NODE_OPTIONS,
  createTransport,
  resolveBootstrapConfig,
} from './frontdoor';
export type { NodeOptions, ClusterOptions, AgentOptions, TlsConfig } from './frontdoor';

// Application Framework
export { ApplicationModule } from './applications/ApplicationModule';
export { ApplicationRegistry } from './applications/ApplicationRegistry';
export * from './applications/types';

// Pipeline application module
//
// F4 narrowing (v0.14): replaced `export * from './applications/pipeline'`
// with an explicit named list. Dropped from public surface:
//   - PipelineRun (internal-shaped; already @deprecated — use PipelineRunSnapshot)
//   - PipelineRunResult (structural alias for PipelineRun)
//   - PipelineExecutor / PipelineExecutorOptions / ApprovalAuthorizer
//     (internal executor machinery; consumers use PipelineModule)
//   - PipelineRunResource (internal ResourceRouter descriptor)
// All pipeline definition types, run-status types, event map, validation,
// LLMClient, and PipelineModule/PipelineModuleConfig stay public.
export { PipelineModule } from './applications/pipeline/PipelineModule';
export type { PipelineModuleConfig, PendingApprovalRow } from './applications/pipeline/PipelineModule';
export type { PipelineRunSnapshot } from './applications/pipeline/public-types';
export type {
  // Definition types
  NodeType,
  TriggerType,
  TriggerNodeData,
  LLMProvider,
  LLMNodeData,
  TransformType,
  TransformNodeData,
  ConditionNodeData,
  ActionType,
  ActionNodeData,
  ForkNodeData,
  JoinMode,
  JoinMergeStrategy,
  JoinNodeData,
  Approver,
  ApprovalTimeoutAction,
  ApprovalNodeData,
  NodeData,
  PipelineNode,
  PipelineEdge,
  TriggerBinding,
  PipelineStatus,
  PipelineDefinition,
  // Runtime types
  RunStatus,
  StepStatus,
  ApprovalRecord,
  StepExecution,
  PipelineRunTrigger,
  PipelineRunError,
  PipelineEventMap,
  BreakpointAction,
  // hub#2226: edit-and-continue
  ContextPatch,
  ContextValidator,
  JsonPatchOperation,
  PatchEntry,
  PatchResult,
  // Validation
  ValidationCode,
  ValidationIssue,
  // NB: pipeline's `ValidationResult` is NOT re-exported at package root
  // because `messaging/schema` already exports a `ValidationResult` (schema
  // validation). Pipeline consumers who need the pipeline-specific shape
  // can import from 'distributed-core/applications/pipeline'.
  ValidationResult as PipelineValidationResult,
} from './applications/pipeline/types';
// UnauthorizedApprovalError is already exported from './common/errors' below.
// LLM client interface + test fixture
export type { LLMClient, LLMChunk, LLMStreamOptions } from './applications/pipeline/LLMClient';
export { FixtureLLMClient } from './applications/pipeline/LLMClient';

// Transport modules
//
// F1 narrowing (v0.14): replaced `export *` wildcards with explicit named
// lists. Internal types (MessageBatcher, RetryManager, CircuitBreaker,
// MessageAuth) are no longer on the public surface. Consumers configure
// transport via `Cluster.create()` / `ClusterTransportConfig`.
export { Transport } from './transport/Transport';
export { InMemoryAdapter } from './transport/adapters/InMemoryAdapter';
export { WebSocketAdapter } from './transport/adapters/WebSocketAdapter';
export { ClientWebSocketAdapter } from './transport/adapters/ClientWebSocketAdapter';
export type { ClientWebSocketAdapterOptions, ClientConnection, ClientMessage } from './transport/adapters/ClientWebSocketAdapter';
export { TCPAdapter } from './transport/adapters/TCPAdapter';
export { HTTPAdapter } from './transport/adapters/HTTPAdapter';
export type { HTTPAdapterConfig } from './transport/adapters/HTTPAdapter';
export { UDPAdapter } from './transport/adapters/UDPAdapter';
export { GossipMessage } from './gossip/transport/GossipMessage';
export { GossipBackoff } from './gossip/transport/GossipBackoff';
export type { GossipBackoffConfig } from './gossip/transport/GossipBackoff';
export { MessageCache } from './transport/MessageCache';
export type { MessageCacheOptions } from './transport/MessageCache';
export { Encryption } from './transport/Encryption';
export type { EncryptionOptions, EncryptedData, KeyInfo } from './transport/Encryption';

// Metrics modules
export * from './monitoring/metrics/MetricsTracker';
export * from './monitoring/metrics/MetricsExporter';
export { MetricsRegistry } from './monitoring/metrics/MetricsRegistry';
export type { MetricLabels, MetricSample, HistogramSnapshot, RegistrySnapshot } from './monitoring/metrics/MetricsRegistry';
// In-process sliding-window rate primitive; complements MetricsRegistry's
// counter/gauge/histogram for consumers that need a "current rate per
// second" number locally without a Prometheus scrape.
export { RateTracker } from './monitoring/metrics/RateTracker';
export { PrometheusHttpExporter, formatPrometheus } from './monitoring/metrics/PrometheusExporter';

// Diagnostics modules
export * from './diagnostics/DiagnosticTool';
export * from './diagnostics/ChaosInjector';

// Persistence modules
//
// F2 narrowing (v0.14): replaced `export *` wildcards with explicit named
// exports. Internal LSM tunables, segment-manager internals, and WAL
// replayer guts are no longer on the public surface. Consumers configure
// persistence via `Cluster.create()` config or the public KVStore /
// WriteAheadLog / OffsetStore interfaces.
export { StateStore } from './persistence/StateStore';
export { WriteAheadLog } from './persistence/WriteAheadLog';
export { BroadcastBuffer } from './persistence/BroadcastBuffer';
export { UnifiedPersistenceFactory, createPersistenceLayer } from './persistence/PersistenceFactory';
export type { PersistenceLayer, StateStoreConfig } from './persistence/PersistenceFactory';
export { WALWriterImpl, WALReaderImpl, WALFileImpl, WALCoordinatorImpl, WALSegmentManager } from './persistence/wal';
export type { WALEntry, EntityUpdate, WALConfig, WALWriter, WALReader, WALFile, WALCoordinator } from './persistence/wal';
export { InMemorySnapshotVersionStore, WALSnapshotVersionStore } from './persistence/snapshot';
export type { SnapshotEntry, SnapshotType, StoreSnapshotOptions, ISnapshotVersionStore } from './persistence/snapshot';
export { CheckpointFencer } from './persistence/checkpoint/CheckpointFencer';
export type { Flushable } from './persistence/checkpoint/CheckpointFencer';

// Identity modules
export * from './identity/NodeMetadata';
export * from './identity/KeyManager';
export { RotatingKeyManager } from './identity/RotatingKeyManager';
export type { RotatingKeyManagerConfig } from './identity/RotatingKeyManager';
export { loadOrCreateNodeId } from './identity/NodeIdentity';

// Geographic routing
export { calculateDistance, parseCoordinates, findClosestNode } from './geographic/distance';
export type { Coordinates } from './geographic/distance';
export { GeographicGossip } from './geographic/GeographicGossip';
export type { GeographicGossipMessage, GossipTarget } from './geographic/GeographicGossip';
export { RegionSelector } from './geographic/RegionSelector';
export type { NodeInfo } from './geographic/RegionSelector';

// Common modules
export * from './common/Node';
export * from './common/utils';
export { MessageCompressor, DEFAULT_COMPRESSION_THRESHOLD, type CompressionResult, type CompressionOptions } from './utils/compression';
export { RateLimiter } from './common/RateLimiter';
export type { RateLimiterConfig, RateLimitResult } from './common/RateLimiter';
export type { LifecycleAware } from './common/LifecycleAware';
export { CoreError, NotStartedError, AlreadyStartedError, ConflictError, TimeoutError as CoreTimeoutError, EntityNotFoundError, EntityAlreadyExistsError, MetricConflictError, NotOwnedByNodeError, InvalidKeyError, UnauthorizedApprovalError, InvalidRunStateError, PatchValidationError, MalformedEncryptedPayloadError, WireFormatVersionError, PeerNotFoundError, PeerNotAliveError, PeerSendTimeoutError, PeerRequestTimeoutError, PeerBackpressureError, PeerHandlerError, PeerDisconnectedError, StaleLeaderError, RemoteOwnerError, SessionNotLocalError } from './common/errors';

// Messaging modules
//
// F3 narrowing (v0.14): replaced `export * from './messaging'` with an
// explicit named list. Dropped from public surface:
//   - registerSessionHandlers / registerAuthHandlers / registerDiagnosticsHandlers
//     (gateway-app-shaped, already @deprecated in v0.13.x)
//   - SessionMessageType / AuthMessageType / DiagnosticsMessageType
//   - Router / RoutedMessage / MessageHandler (internal message-dispatch types)
//   - createRouter (convenience function for the above)
// Consumer-relevant exports retained: EventBus, BusEvent, EventBusConfig,
// EventBusCompactionOptions, PublicBusEvent, EventBusFactory,
// LocalEventBusConfig, PeerMessaging + peer types.
export { EventBus } from './messaging/EventBus';
export type { BusEvent, EventBusConfig, EventBusCompactionOptions, PublicBusEvent } from './messaging/EventBus';
export { EventBusFactory } from './messaging/EventBusFactory';
export type { LocalEventBusConfig } from './messaging/EventBusFactory';
export { PeerMessaging } from './messaging/peer/PeerMessaging';
export { PeerMessageDispatcher } from './messaging/peer/PeerMessageDispatcher';
export type {
  PeerEnvelope,
  PeerEnvelopeKind,
  PeerMessagingConfig,
  PeerMessageHandler,
  PeerRequestHandler,
  PeerMessageContext,
  PeerBackpressureMode,
  SendOptions,
  RequestOptions,
  Unsubscribe,
} from './messaging/peer/types';
export type {
  PeerMessageDispatcherOptions,
  MessageHandler as PeerDispatchMessageHandler,
  RequestHandler as PeerDispatchRequestHandler,
} from './messaging/peer/PeerMessageDispatcher';

// Hinted-handoff durable queue (Phase F4 / v0.9.0)
export { HintedHandoffQueue } from './messaging/handoff';
export type { HintedHandoffOptions, Hint } from './messaging/handoff';
// U2 — Retry / backoff / DLQ layer over HintedHandoffQueue
export { RetryBackoffQueue } from './messaging/handoff';
export type { RetryBackoffOptions, RetryHintMeta } from './messaging/handoff';

// Connection modules
export * from './connections/Connection';
export * from './connections/ConnectionManager';
export * from './connections/ConnectionRegistry';
export * from './connections/Session';
export * from './connections/types';

// Routing — ResourceRouter, placement strategies, consistent hashing, cross-node sync, forwarding, auto-reclaim
export {
  ResourceRouter,
  ResourceRouterFactory,
  ResourceRouterSyncAdapter,
  AutoReclaimPolicy,
  LocalPlacement,
  HashPlacement,
  LeastLoadedPlacement,
  RandomPlacement,
  ForwardingRouter,
  LocalResourceError,
  UnroutableResourceError,
  HttpForwardingTransport,
  MisdirectedError,
  ForwardingTimeoutError,
  ForwardingServer,
  HttpsForwardingTransport,
  HttpsForwardingServer,
  ZoneSpreadPlacement,
  RangePartitioner,
} from './routing';
export type { ZoneSpreadDecision } from './routing';
export type {
  RouteTarget,
  ResourceHandle,
  ClaimOptions,
  ResourceRouterConfig,
  PlacementStrategy,
  ResourceRouterSyncAdapterConfig,
  AutoReclaimPolicyConfig,
  ForwardingTransport,
  ForwardingRouterConfig,
  HttpForwardingTransportConfig,
  ForwardingServerConfig,
  ForwardingHandler,
  HttpsForwardingTransportConfig,
  HttpsForwardingServerConfig,
} from './routing';
export { RebalancePolicy } from './routing/RebalancePolicy';
export type { RebalancePolicyConfig, RebalanceTrigger } from './routing/RebalancePolicy';

// Entity registries — factory + cross-node sync adapter + bootstrap
export { EntityRegistryFactory } from './cluster/entity/EntityRegistryFactory';
export type { EntityRegistryType, EntityRegistryFactoryConfig } from './cluster/entity/EntityRegistryFactory';
export type { EntityRegistry, EntityRecord, EntityWriteOptions } from './cluster/entity/types';
export { CrdtEntityRegistry } from './cluster/entity/CrdtEntityRegistry';
export type { CrdtRegistryOptions } from './cluster/entity/CrdtEntityRegistry';
export { InMemoryEntityRegistry } from './cluster/entity/InMemoryEntityRegistry';
export { EntityRegistrySyncAdapter } from './cluster/entity/EntityRegistrySyncAdapter';
export type { EntityRegistrySyncAdapterConfig } from './cluster/entity/EntityRegistrySyncAdapter';
export { EntityRegistryBootstrapper } from './cluster/entity/EntityRegistryBootstrapper';
export type { EntityRegistryBootstrapperConfig, BootstrapResult } from './cluster/entity/EntityRegistryBootstrapper';
export { EntityTypeRegistry } from './cluster/entity/EntityTypeRegistry';
export type { EntityTypeDefinition, EntityTypeValidator } from './cluster/entity/EntityTypeRegistry';

// Raft consensus
export { RaftEntityRegistry } from './cluster/raft/RaftEntityRegistry';
export type {
  RaftConfig,
  RaftTimerConfig,
  RaftNodeRole,
  RaftLogEntry,
  RaftCommand,
  RaftClusterConfig,
  RaftSnapshot,
} from './cluster/raft/types';
export { DEFAULT_RAFT_CONFIG } from './cluster/raft/types';
export {
  NotLeaderError,
  LeadershipLostError,
  RaftTimeoutError,
  RaftSnapshotError,
} from './cluster/raft/errors';

// Pluggable Raft state machine surface (techdebt 5.3 — raft-track barrel parity)
export type { IRaftStateMachine } from './cluster/raft/state/IRaftStateMachine';
export { RaftStateMachineBase } from './cluster/raft/state/RaftStateMachineBase';
export { EntityStateMachine } from './cluster/raft/state/EntityStateMachine';
export type { RaftRpcSigner } from './cluster/raft/rpc/RaftRpcRouter';

// Multi-Raft (F2)
export { MultiRaftCoordinator, RaftGroup } from './cluster/raft/multi';
export type {
  MultiRaftCoordinatorOptions,
  MultiRaftCoordinatorEvents,
  CreateGroupOptions,
  RaftGroupEvents,
} from './cluster/raft/multi';

// U3 — raftFanOut adapter. Sibling to quorumFanOut; lets a RaftGroup
// compose with B1 RequestCoordinator.
export { raftFanOut } from './cluster/raft/multi';
export type { RaftFanOutOptions } from './cluster/raft/multi';

// Distributed coordination — locks, leader election, sessions, quorum, failure
export { DistributedLock, LeaderElection, ClusterLeaderElection, QuorumDistributedLock, ScopedLock } from './cluster/locks';
export type { LockHandle, DistributedLockConfig, LeaderElectionConfig, ClusterLeaderElectionConfig, QuorumDistributedLockConfig } from './cluster/locks';
export { ClusterScope } from './cluster/ClusterScope';
export { DistributedSession } from './cluster/sessions';
export type { DistributedSessionConfig, SessionInfo } from './cluster/sessions';
export { FailureDetectorBridge, PubSubHeartbeatSource } from './cluster/failure';
export type { FailureDetectorBridgeTargets, FailureDetectorBridgeConfig, PubSubHeartbeatSourceConfig, HeartbeatPayload } from './cluster/failure';

// Persistence atomicity helpers
export { atomicWriteFile, fsyncFile } from './persistence/atomicWrite';

// Distributed configuration and service discovery
export { ConfigManager, ConfigValidationError, UnknownConfigKeyError } from './cluster/config';
export type { ConfigValidator, ConfigKeyDefinition, ConfigChangeEvent, ConfigManagerConfig } from './cluster/config';
export { ServiceRegistry, UnknownServiceError } from './cluster/discovery';
export type { ServiceEndpoint, SelectionStrategy, ServiceRegistryConfig } from './cluster/discovery';

// Gateway domain — PubSub, Presence, Channel, Queue, MessageRouter
//
// F5 narrowing (v0.14): replaced `export * from './gateway'` with an
// explicit named list. All gateway sub-module types are intentionally
// public (they form the runtime-config surface for gateway consumers).
// This named list prevents future internal additions from auto-leaking.
export { PubSubManager } from './gateway/pubsub/PubSubManager';
export { SignedPubSubManager } from './gateway/pubsub/SignedPubSubManager';
export type { SignedPubSubManagerConfig, SignedMessage } from './gateway/pubsub/SignedPubSubManager';
export type {
  PubSubHandler,
  PubSubMessageMetadata,
  Subscription,
  PubSubConfig,
  PubSubStats,
} from './gateway/pubsub/types';
export { PresenceManager } from './gateway/presence/PresenceManager';
export type {
  PresenceEntry,
  PresenceConfig,
  PresenceStats,
} from './gateway/presence/types';
export { ChannelManager } from './gateway/channel/ChannelManager';
export type {
  ChannelConfig,
  ChannelInfo,
  ChannelManagerConfig,
  ChannelStats,
} from './gateway/channel/types';
export { DurableQueueManager } from './gateway/queue/DurableQueueManager';
export type {
  QueueMessage,
  QueueMessageStatus,
  QueueHandler,
  QueueConsumer,
  DurableQueueConfig,
  QueueStats,
} from './gateway/queue/types';
export { MessageRouter } from './gateway/routing/MessageRouter';
export type { MessageRouterStats } from './gateway/routing/MessageRouter';
export { EvictionTimer } from './gateway/eviction/EvictionTimer';
export type { EvictionCallback } from './gateway/eviction/EvictionTimer';
export { UpdateCoalescer } from './gateway/coalescing/UpdateCoalescer';
export type { FlushHandler, MergeFunction, UpdateCoalescerOptions } from './gateway/coalescing/UpdateCoalescer';
export { SharedStateManager } from './gateway/state/SharedStateManager';
export type {
  SharedStateAdapter,
  SharedStateManagerConfig,
  SharedStateManagerStats,
  SharedStateSession,
} from './gateway/state/types';
export { BackpressureController } from './gateway/backpressure/BackpressureController';
export type {
  BackpressureConfig,
  BackpressureStats,
  DropStrategy,
  EnqueueResult,
} from './gateway/backpressure/BackpressureController';
export { AdmissionGate } from './gateway/backpressure/AdmissionGate';
export type {
  AdmissionGateOptions,
  AdmissionGateStats,
} from './gateway/backpressure/AdmissionGate';

// CRDT clock primitive — Hybrid Logical Clock. Skew-tolerant total ordering
// for future CRDT versions; existing LWWRegister/MVRegister keep their
// `(timestamp, nodeId)` ordering for back-compat.
export { HybridLogicalClock, HLCDriftError } from './crdt/HybridLogicalClock';
export type { HLCTimestamp } from './crdt/HybridLogicalClock';

// Last-writer-wins single-value register. Re-exported at the package root
// so consumers don't have to reach into `dist/crdt/LWWRegister`.
export { LWWRegister } from './crdt/LWWRegister';
export type { LWWRegisterState } from './crdt/LWWRegister';

// HLC-aware sibling of LWWRegister. Compares on (l, c, nodeId) so callers
// with HLC timestamps in flight don't have to collapse to physical-only
// (which loses the logical counter `c`).
export { HLCRegister } from './crdt/HLCRegister';
export type { HLCRegisterState } from './crdt/HLCRegister';

// U13 — Causal-stable tombstone GC. Tracker aggregates per-replica HLC
// frontiers; the GC sweeps a Tombstoned<K> adapter and removes any
// tombstones whose causal time is at or below the cluster-wide stable
// frontier. Library ships interfaces + reference implementations; the
// per-CRDT adapter and the peer frontier transport are consumer-wired.
export {
  StableFrontierTracker,
  CausalStableGC,
} from './crdt/tombstoneGC';
export type {
  Tombstoned,
  GCResult,
  StableFrontierTrackerOptions,
  CausalStableGCOptions,
} from './crdt/tombstoneGC';

// ─── Library expansion (Phase A/B/C) — primitives for consumer-side
// data systems (queue, KV, wide-column). Library ships interfaces +
// in-memory references; consumers bring storage backends.

// A1 — Partition descriptor + partition map. Foundational placement +
// replication descriptor consumed by every protocol below.
export { makePartition, InMemoryPartitionMap } from './cluster/partition';
export type {
  Partition,
  PartitionMap,
  PartitionId,
  NodeId,
  KeyRange,
  ReplicationPolicy,
} from './cluster/partition';

// Partition split + merge managers
export { PartitionSplitManager } from './cluster/partition';
export { PartitionMergeManager } from './cluster/partition';
export type {
  PartitionMergeManagerOptions,
  MergeResult,
  PartitionMergeEvents,
} from './cluster/partition';

// A4 — Tunable consistency level + capability advertisement.
// U8 — Zone-aware consistency thresholds (LOCAL_QUORUM / EACH_QUORUM).
export {
  UnsupportedConsistencyError,
  computeZoneAwareThreshold,
} from './cluster/consistency';
export type {
  ConsistencyLevel,
  ConsistencyAware,
  ZoneAwareThreshold,
  ZoneAwareThresholdInput,
} from './cluster/consistency';

// A2 — Per-partition KV storage. Interface + in-memory reference; no
// filesystem default, consumers bring backends.
export { MemoryKVStore } from './persistence/kv';
export type {
  KVStore,
  KVStoreFactory,
  KVEntry,
  KVSnapshot,
  ScanOptions,
  MemoryKVStoreOptions,
  PaginatedKVStore,
  PagedScanOptions,
  PagedScanResult,
  ScanCursor,
} from './persistence/kv';

// U1 — Per-key TTL primitive. Generic Expirable<K> interface +
// in-memory reference + background TTLSweeper. Consumers wire the
// sweeper's onExpire to their underlying store's delete.
export { InMemoryTTLStore, TTLSweeper } from './persistence/ttl';
export type {
  Expirable,
  TTLSpec,
  TTLState,
  TTLSweepResult,
} from './persistence/ttl';

// U4 — Async leader-follower replication. Simpler-than-Raft primitive:
// single leader, async log streaming, NO quorum, NO election. Failover
// is the consumer's concern.
export {
  LeaderFollower,
  InMemoryLeaderFollowerTransport,
  LeaderFollowerBus,
} from './cluster/replication/leaderFollower';
export type {
  LeaderFollowerOptions,
  LeaderFollowerTransport,
  ReplicationMessage,
} from './cluster/replication/leaderFollower';

// U5 — Conditional write / CAS protocol. Generic compare-and-swap with
// versioned reference impl over any KVStore. Single-key only; multi-key
// is C4 territory.
export { VersionedKVStoreCAS } from './cluster/conditional';
export type {
  ConditionalProtocol,
  CASResult,
  VersionedValue,
  VersionedKVStoreCASOptions,
} from './cluster/conditional';

// T1 — Standard message envelope. Foundational shape for the
// expansion-3 SQS/Kafka-shaped consumer toolkit (T2 idempotent producer,
// T3 batch ops, T4 delay queue, T5 blocking receive, T6 consumer groups,
// T8 streaming subscribe, T9 DLQ, …). Plain data + small pure helpers.
export type {
  Envelope,
  EnvelopeId,
  WrapOptions,
  IncrementAttemptOptions,
} from './messaging/envelope';
export {
  wrap,
  incrementAttempt,
  withAttributes,
  defaultEnvelopeId,
} from './messaging/envelope';

// T10 — Pause / resume per queue (operational kill switch). State
// primitive that consumers compose into their own state-machine
// commands. Pause-with-TTL via `untilMs?` for incident auto-recovery.
// Snapshot / restore so it slots into RaftStateMachineBase's
// exportUserState / importUserState.
export type {
  Pausable,
  PauseState,
  PauseOptions,
  PauseQueryOptions,
  InMemoryPauseControlOptions,
} from './messaging/queue';
export { InMemoryPauseControl } from './messaging/queue';

// T11 — In-flight tracker + drain helper. Sync set primitive (snapshot/
// restore safe inside Raft applyCommand) plus a Promise-based
// `waitForEmpty` for the orchestrator side. The `drain` free function
// composes Pausable (T10) + InflightTracker into the standard graceful-
// shutdown sequence used by SIGTERM/preStop hooks.
export type {
  InflightTracker,
  InMemoryInflightTrackerOptions,
  WaitForEmptyOptions,
  WaitForEmptyResult,
  Drainable,
  DrainKind,
  DrainOptions,
  DrainResult,
} from './messaging/queue';
export { InMemoryInflightTracker, drain } from './messaging/queue';

// T13 — Queue introspection. Pure helpers (paginatePending / peekPending /
// findStuckLeases / summarizeQueue / aggregateFailures / redactPage) +
// QueueInspector contract + InMemoryQueueInspector reference impl that
// adapts sync state-providers into the async inspector surface. Library
// stays out of the read-consistency policy (linearizable vs local-stale)
// and the HTTP/CLI surface — consumer wraps.
export type {
  LeaseLike,
  DLQEntryLike,
  Redactor,
  Page,
  FailureSummaryEntry,
  FailureSummary,
  QueueSummary,
  PaginatePendingOptions,
  FindStuckLeasesOptions,
  SummarizeQueueArgs,
  AggregateFailuresOptions,
  ListPendingOptions,
  ListInflightOptions,
  StuckLeasesOptions,
  FailureSummaryOptions,
  QueueInspector,
  QueueStateProviders,
} from './messaging/queue';
export {
  paginatePending,
  peekPending,
  findStuckLeases,
  summarizeQueue,
  aggregateFailures,
  redactPage,
  InMemoryQueueInspector,
} from './messaging/queue';

// T5 — Notifier + blockingReceive. Per-process change signal that
// consumers fire from `applyCommand` on enqueue; workers compose it
// with `blockingReceive` to long-poll instead of busy-looping a Raft
// proposal. Spurious wakes handled transparently. Library does not
// arbitrate fairness across waiters.
export type {
  Notifier,
  NotifyWaitOptions,
  NotifyWaitResult,
  InMemoryNotifierOptions,
  BlockingReceiveOptions,
} from './messaging/queue';
export { InMemoryNotifier, blockingReceive } from './messaging/queue';

// T9 — DLQ inspection + redrive. Storage + admin surface for failed
// messages. Standalone primitive that consumers wire into v0.9 U2's
// `dlqHandler` callback (or any other failure-routing path). Bounded
// attempt-history per entry; redrive optionally resets attemptCount;
// regex-based failure-kind filter for selective ops actions. Library
// does not pick an authz / persistence / retention policy.
export type {
  AttemptRecord,
  DLQEntry,
  PutOptions,
  DLQFilter,
  DLQListOptions,
  RedriveOptions,
  RedriveResult,
  RedriveAllOptions,
  PurgeAllOptions,
  PurgeResult,
  RedriveSink,
  DeadLetterQueue,
  InMemoryDeadLetterQueueOptions,
} from './messaging/queue';
export { InMemoryDeadLetterQueue } from './messaging/queue';

// T8 — Streaming subscribe. Push-style consumer over a structural
// SubscribableQueue<T,L> adapter: worker pool of `concurrency` size,
// auto-ack semantics (handler resolve→ack, throw→nack-retry, explicit
// nack honored), opt-in visibility heartbeat via `visibilityRenewMs` +
// `queue.extendVisibility`, AbortSignal on stop({drain:false}), and
// best-effort drain-with-timeout. No internal buffer — concurrency IS
// the backpressure.
export type {
  SubscriberLease,
  SubscribableQueue,
  HandlerResult,
  HandlerContext,
  Handler,
  ErrorPhase,
  ErrorContext,
  SubscribeOptions,
  StopOptions,
  StopResult,
  Subscriber,
} from './messaging/queue';
export { InMemorySubscriber } from './messaging/queue';

// T2 — Idempotent producer + DedupStore. SQS-FIFO-style window dedup:
// dedupKey → originalEnvelopeId with TTL window (default 5 min).
// Race-safe atomic putIfAbsent on the store; producer rolls back the
// reservation on enqueue failure so retries with the same dedupKey
// aren't permanently dropped. Library does not pick the dedup scope
// (per-queue / per-group / cluster-wide) — consumer wires the
// DedupStore impl. Reference InMemoryDedupStore composes v0.9 U1
// InMemoryTTLStore for the TTL half.
export type {
  PutIfAbsentResult,
  DedupStore,
  InMemoryDedupStoreOptions,
  SendAccepted,
  SendDeduped,
  SendResult,
  ProducerSink,
  IdempotentProducer,
  InMemoryIdempotentProducerOptions,
} from './messaging/queue';
export {
  InMemoryDedupStore,
  InMemoryIdempotentProducer,
} from './messaging/queue';

// T3 — Batched send/receive. BatchedQueue<T,L> contract that consumers'
// Raft state machines implement to amortize N → 1 consensus rounds.
// Per-item BatchEnqueueResult / BatchCompleteResult shapes (SQS-style).
// `batchEnqueueViaSink` helper for consumers without real batching yet.
// Reference InMemoryBatchedQueue includes an `asSubscribableQueue()`
// adapter so it composes with T8 Subscriber out of the box.
export type {
  BatchEnqueueResult,
  BatchCompleteResult,
  BatchLeaseOptions,
  BatchNackOptions,
  BatchLease,
  BatchedQueue,
  InMemoryBatchedQueueOptions,
} from './messaging/queue';
export {
  batchEnqueueViaSink,
  InMemoryBatchedQueue,
} from './messaging/queue';

// T4 — Delayed delivery. DelayedStore<T> sync state primitive (sorted
// by delayUntilMs, snapshot-friendly) + DelayedSweeper that drains due
// entries on an interval and hands them to a consumer-supplied
// onPromote callback. Mirrors v0.9 U1 TTLSweeper shape: idempotent
// start/stop, single in-flight sweep, batchSize cap, unref'd timer,
// onPromoteError sink. Library does NOT cap max delay (SQS caps at
// 15min; we don't) and does NOT ship a separate enqueueAt surface —
// delay reads from env.delayUntilMs (T1 envelope shape).
export type {
  DelayedStore,
  DelayedSweepResult,
  DelayedSweeperOptions,
} from './messaging/queue';
export { InMemoryDelayedStore, DelayedSweeper } from './messaging/queue';

// T15 — Declarative queue admin. SQS/Kafka-shaped lifecycle surface:
// create (idempotent, returns existed flag) / list / describe / alter
// (shallow merge) / delete (purge or drain mode). Library does NOT
// own the queue's state-machine work — consumers wire optional
// QueueLifecycle hooks (onCreate / onAlter / onDelete / drain) for
// their queue plumbing. Drain hook should compose T11. Reference
// InMemoryQueueAdmin tracks descriptors + delegates queue-side work
// via the lifecycle bag.
export type {
  QueueConfig,
  QueueDescriptor,
  DeleteOptions,
  AdminResult,
  DeleteResult,
  QueueLifecycle,
  QueueAdmin,
  InMemoryQueueAdminOptions,
} from './messaging/queue';
export { InMemoryQueueAdmin } from './messaging/queue';

// T14 — Per-identity quotas / throttling. Token-bucket per identity
// with optional produce-msg-rate, consume-msg-rate, and storage-bytes
// limits. checkProduce / checkConsume return retryAfterMs on denial;
// recordStorage / releaseStorage track byte usage with hard cap.
// Per-identity buckets — no shared-pool semantics; over-quota tenant
// does NOT block others. Library does not pick persistence — reference
// impl is in-memory; consumers wanting cluster consensus on limits
// swap in a Raft-backed QuotaManager.
export type {
  QuotaLimits,
  QuotaUsage,
  QuotaRow,
  QuotaCheckResult,
  StorageCheckResult,
  QuotaManager,
  InMemoryQuotaManagerOptions,
} from './messaging/queue';
export { InMemoryQuotaManager } from './messaging/queue';

// T17 — Replay-from-offset / time-travel reads. Replayer<T> walks a
// bounded slice of an envelope log invoking a handler per envelope.
// OffsetSpec accepts explicit number, { atMs }, 'earliest', 'latest'.
// from is inclusive; to is exclusive (half-open [from, to)). Concurrency
// > 1 dispatches in chunks (offset-ordered start, may interleave on
// completion). Handler MUST be idempotent — replay produces duplicates
// if the handler has already processed the offset. Reference impl
// `InMemoryReplayLog` is also a ReplayLog<T> (append-only log + replay).
// Library does NOT ship a durable WAL or timestamp-secondary index —
// consumers wire those for production-grade time seek.
export type {
  OffsetSpec,
  ReplayContext,
  ReplayOptions,
  ReplayResult,
  Replayer,
  ReplayLog,
  InMemoryReplayLogOptions,
} from './messaging/queue';
export { InMemoryReplayLog } from './messaging/queue';

// T7 — Offset commit log. Per-(groupId, partitionId) committed offsets
// — Kafka __consumer_offsets analog. Logical dep on T6 is loose
// (groupId is opaque). commit / fetch / listGroups /
// listPartitionsForGroup / reset (number, 'earliest', 'latest' via
// LatestOffsetResolver) / remove. Reference InMemoryOffsetStore is
// non-monotonic (commits are pure overwrites — consumers wanting
// monotonic-only decorate). Library does NOT pick storage backend or
// at-least-once vs exactly-once policy.
export type {
  OffsetPartitionId,
  CommittedOffset,
  OffsetResetTarget,
  LatestOffsetResolver,
  OffsetStore,
  InMemoryOffsetStoreOptions,
} from './messaging/queue';
export { InMemoryOffsetStore, FencedOffsetStore, StaleGenerationError } from './messaging/queue';

// T12 — Standard queue + consumer-group metrics. Wires `dc_queue_*` +
// `dc_consumer_group_*` names + labels into MetricsRegistry — matches
// the convention confirmed with gateway team (handoff #4) used by
// FailureDetector / Raft / PeerMessaging. Two thin emitters:
// QueueMetrics (per-queue) + ConsumerGroupMetrics (per-group, with
// per-partition lag/committed-offset gauges + per-group members gauge
// + rebalance counter). recordFromQueueSummary auto-populates from a
// T13 QueueSummary. Cardinality contract: `queue` and `groupId` are
// caller-supplied — bounded enums only, do NOT allocate per-request.
export type {
  QueueMetricsOptions,
  ConsumerGroupMetricsOptions,
} from './messaging/queue';
export {
  QueueMetrics,
  ConsumerGroupMetrics,
  QUEUE_METRIC_NAMES,
  CONSUMER_GROUP_METRIC_NAMES,
  OLDEST_PENDING_AGE_NONE,
} from './messaging/queue';

// T6a — Partition assignors for ConsumerGroup. Pure functions: take
// member set + partition set, return deterministic member→partitions
// assignment. RangeAssignor (Kafka default; contiguous slices, extras to
// lex-min members) + RoundRobinAssignor (cycle-by-index; most-even
// spread). Both sort inputs internally so output is order-independent —
// required for Raft-replica determinism when applied inside a Rebalance
// command. StickyAssignor deferred until a real consumer pull signal.
export type { MemberId, AssignmentPartitionId, Assignor } from './messaging/queue';
export { RangeAssignor, RoundRobinAssignor } from './messaging/queue';

// U12 — Schema registry. General-purpose versioned schema storage +
// validation. Reference impl is in-memory; JSON Schema validator uses
// `ajv` when available and falls back to a small hand-rolled validator.
// ajv is NOT a runtime dependency.
export { InMemorySchemaRegistry, JsonSchemaValidator } from './messaging/schema';
export type {
  SchemaRegistry,
  SchemaValidator,
  SchemaName,
  SchemaVersion,
  SchemaHandle,
  Schema,
  RegisteredSchema,
  RegisterOptions,
  EvolveOptions,
  ValidationResult,
  ValidationError,
  InMemorySchemaRegistryOptions,
  JsonSchemaValidatorOptions,
} from './messaging/schema';

// B3 + C2 — Per-partition mutation log with cursor-based tail, plus the
// secondary-index hook (interface only; consumers implement their own
// index types). LOSSY in-memory ring buffer; consumers wire durable
// implementations over WAL / RaftLog themselves.
export { InMemoryChangeFeed, CursorEvictedError } from './cluster/changefeed';
export type {
  ChangeFeed,
  Mutation,
  Cursor,
  MutationWithCursor,
  SecondaryIndexHook,
  InMemoryChangeFeedOptions,
} from './cluster/changefeed';

// B1 — Generic RequestCoordinator. Stateless orchestration shell that
// pairs a partition resolver with a fan-out callback per consistency
// level. Consumers wire their own protocol-specific FanOut.
export {
  RequestCoordinator,
  CoordinatorTimeoutError,
  PartitionNotFoundError,
} from './cluster/coordinator';
export type {
  CoordinateOptions,
  FanOut,
  CoordinatorOutcome,
  RequestCoordinatorOptions,
} from './cluster/coordinator';

// C5 — LSM compaction primitives. Interface + leveled reference policy +
// scheduler. NO LSM tree shipped; consumers plug their storage in via
// readState/execute callbacks.
export {
  LeveledCompactionPolicy,
  CompactionScheduler,
  SizeTieredCompactionPolicy,
  TimeWindowCompactionPolicy,
} from './persistence/kv/lsm';
export type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
  LevelStats,
  SegmentId,
  SegmentMeta,
  LeveledCompactionPolicyOptions,
  CompactionMetricsSink,
  CompactionSchedulerOptions,
  SizeTieredCompactionPolicyOptions,
  TimeWindowCompactionPolicyOptions,
} from './persistence/kv/lsm';

// C1 — Anti-entropy / Merkle sync. Background reconciler that compares
// per-replica KVStore contents and exchanges diverging key ranges.
// Transport is caller-supplied — pass a `MerkleTransport` (preferred for
// production; ships with `HttpMerkleTransport` reference impl) or the
// `fetchSubtree`/`fetchValues` callbacks (preferred for in-process tests).
export {
  MerkleSyncer,
  MerkleTree,
  HttpMerkleTransport,
  HttpMerkleServer,
  MerkleTransportError,
  MerkleTransportTimeoutError,
} from './cluster/antientropy';
export type {
  MerkleSyncerOptions,
  MerkleSubtree,
  ConflictResolver,
  SyncResult,
  MerkleTransport,
  HttpMerkleTransportConfig,
  HttpMerkleServerConfig,
  PeerEndpoints,
} from './cluster/antientropy';

// B2 — Dynamo-style quorum read/write protocol. Coordinator picks RF
// replicas, fans out, awaits R/W acks per consistency level, falls back
// to HintedHandoffQueue for unavailable replicas. Composes with B1 via
// `quorumFanOut` adapter.
export {
  QuorumProtocol,
  quorumFanOut,
  QuorumNotReachedError,
  firstWinsAggregator,
} from './cluster/quorum';
export type {
  QuorumProtocolOptions,
  QuorumFanOutOptions,
  ReplicaOp,
  ResponseAggregator,
} from './cluster/quorum';

// C3 — Cross-DC replication. Streams ChangeFeed mutations between
// clusters; many-to-many topology with origin-tag loop prevention.
// Transport via consumer-supplied apply callback.
export { CrossDCReplicator, InMemoryCrossDCCursorStore } from './cluster/replication';
export type {
  CrossDCReplicatorOptions,
  CrossDCCursorStore,
  ClusterId,
} from './cluster/replication';

// HTTP — admission-controlled HTTP server primitive
//
// Consolidates the body-cap + read-timeout + admission-control pattern that
// was being re-implemented across managed-nosql-store, SqsHttpServer,
// LockHttpServer, and RedisServer. Body-size enforcement runs BEFORE
// admission so oversized requests don't burn admission slots.
export {
  AdmissionHttpServer,
  AdmissionRejectionError,
  BodyTooLargeError,
  ReadTimeoutError,
  ThrottledError,
} from './server/AdmissionHttpServer';
export type {
  AdmissionHttpServerConfig,
  AdmissionRequest,
  AdmissionResponse,
  ErrorMapping,
} from './server/AdmissionHttpServer';

// Static-file HTTP handler — pluggable into http.createServer alongside
// other route handlers. Accepts an arbitrary `staticDir`; replaces the
// previously-private dashboard.ts helper.
export { serveStatic } from './server/serveStatic';
export type { ServeStaticOptions, StaticHandler } from './server/serveStatic';
export { withOperationTimeout, OperationTimeoutError } from './server/OperationTimeout';

// ─── Persistence: Bloom Filter ──────────────────────────────────────────────
export { BloomFilter } from './persistence/kv/disk';

// ─── Persistence: Cache ─────────────────────────────────────────────────────
export { LRUCache } from './persistence/cache';

// ─── Persistence: TTL Sweeper (generic) ─────────────────────────────────────
export { SimpleTTLSweeper } from './persistence/ttl';
export type { TTLStore, SimpleTTLSweeperOptions } from './persistence/ttl';

// ─── Persistence: Continuous Backups ────────────────────────────────────────
export { ContinuousBackupsManager } from './persistence/backup';
export type { ContinuousBackupsStatus } from './persistence/backup';

// ─── Cluster: Log Replica Replication ───────────────────────────────────────
export { LogReplicator, LogReplicaReceiver, InMemoryLogReplicaTransport } from './cluster/replication/logReplica';
export type { LogReplicaTransport, LogReplicatorConfig, SequencedEntry, LogReplicaReceiverConfig } from './cluster/replication/logReplica';

// ─── Cluster: Read Repair ───────────────────────────────────────────────────
export { ReadRepairManager } from './cluster/quorum/ReadRepairManager';
export type { ReadRepairTransport, FreshnessComparator, ReadRepairManagerConfig, ReplicaReadResponse, ReadRepairStats } from './cluster/quorum/ReadRepairManager';

// ─── Cluster: Admission Control ─────────────────────────────────────────────
export { TokenBucket, CapacityManager, AutoScaler, OnDemandScaler } from './cluster/admission';
export type { TokenBucketConfig, CapacityManagerConfig, AutoScalerConfig, ScalingMetrics, ScaleAction, OnDemandScalerConfig, OnDemandScalingEvent } from './cluster/admission';

// ─── Cluster: Partition Merge Auto-Trigger ──────────────────────────────────
export { PartitionMergeAutoTrigger } from './cluster/partition/PartitionMergeAutoTrigger';
export type { PartitionMergeAutoTriggerConfig } from './cluster/partition/PartitionMergeAutoTrigger';

// ─── Cluster: Partition Split Auto-Trigger ──────────────────────────────────
export { PartitionSplitAutoTrigger } from './cluster/partition/PartitionSplitAutoTrigger';
export type { PartitionSplitAutoTriggerConfig } from './cluster/partition/PartitionSplitAutoTrigger';
