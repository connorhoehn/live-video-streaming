# API Overview

Curated map of the public surface of `distributed-core`. For full type signatures of every exported symbol, generate the TypeDoc reference (`npm run docs:api`) and open `docs/api/index.html`. For consumer wiring see [`INTEGRATION.md`](./INTEGRATION.md).

The package exposes five subpath entrypoints. This document is organised by entrypoint. Within each section, exports are grouped by role: factories / handles / classes / strategies / errors / types.

---

## `distributed-core` (root)

Re-exports everything below plus several additional domains. Use the subpath imports when you can — the root export is here for flexibility, not encouragement.

### Frontdoor (re-exported for convenience)
- `createNode`, `createCluster`, `createAgent` — factories
- `NodeHandle`, `ClusterHandle`, `AgentHandle` — handle classes
- `DEFAULT_NODE_OPTIONS`, `createTransport`, `resolveBootstrapConfig` — advanced overrides
- Types (canonical, preferred): `NodeConfig`, `ClusterFactoryConfig`, `AgentConfig`. The legacy `NodeOptions`, `ClusterOptions`, `AgentOptions` aliases remain exported (functionally identical, soft-`@deprecated` v0.3.6) for source compatibility through v0.4.x. Note: `ClusterFactoryConfig` (not `ClusterConfig`) — `ClusterConfig` is reserved for the `Cluster` facade.

### Cluster framework
- `createClusterNode`, `createRangeHandler`, `RangeCoordinator` — range-based coordination
- `Cluster` — high-level cluster facade with config-driven wiring
- `ClusterManager` — membership, gossip, failure detection
- `MembershipTable` — local view of cluster members
- Types: `ClusterNodeConfig`, `ClusterInfo`, `RangeId`, `RingId`, `CoordinatorType`, `TransportType`, `ClusterConfig`, `PubSubConfig` (formerly `TransportConfig`, deprecated alias retained through v0.3.x; configures cross-node PubSub only — cluster gossip always uses an in-process `InMemoryAdapter`), `RegistryConfig`, `ClusterFailureDetectionConfig`, `ClusterAutoReclaimConfig`, `ClusterLocksConfig`, `Logger`

### Entity registry & sync
- `EntityRegistryFactory` — creates `InMemory`, `WAL`, or `CRDT` registries
- `EntityRegistrySyncAdapter` — cross-node sync over PubSub
- `EntityRegistryBootstrapper` — snapshot-bootstrap for joining nodes
- Types: `EntityRegistrySyncAdapterConfig`, `EntityRegistryBootstrapperConfig`, `BootstrapResult`

### Distributed coordination
- `DistributedLock` — local TTL mutex
- `QuorumDistributedLock` — majority-ACK cluster-wide lock
- `LeaderElection` — single-node leader with renewable lease
- `ClusterLeaderElection` — cluster-visible leader, publishes via `ResourceRouter`
- `DistributedSession` — owned session containers with idle eviction
- `FailureDetectorBridge`, `PubSubHeartbeatSource` — failure detection wiring
- Types: `LockHandle`, `DistributedLockConfig`, `LeaderElectionConfig`, `ClusterLeaderElectionConfig`, `QuorumDistributedLockConfig`, `DistributedSessionConfig`, `SessionInfo`, `FailureDetectorBridgeTargets`, `FailureDetectorBridgeConfig`, `PubSubHeartbeatSourceConfig`, `HeartbeatPayload`

### Observability & introspection
- `ClusterIntrospection` — per-node performance and service inventory
- `StateAggregator` — fleet-wide state rollup with conflict resolution
- `ObservabilityManager` — dashboards, topology queries, scaling analysis
- Types: `PerformanceMetrics`, `LogicalService`, `ClusterState`, `AggregatedClusterState`, `PartitionInfo`, `StateAggregatorConfig`, `ClusterDashboard`, `TopologyQuery`, `ClusterScalingAnalysis`, `ResourcePlacementRecommendation`

### Resource system & topology
- `ResourceRegistry`, `ResourceTypeRegistry` — declarative resource registration
- `ResourceTopologyManager` — observer; surfaces utilization data and emits `topology:optimization-recommendations`. Does NOT trigger migrations on its own — see `RebalanceManager`.
- `RebalanceManager` — single named orchestrator that composes `ResourceTopologyManager` + `RebalancePolicy` + `AutoReclaimPolicy` under one lifecycle. Emits `ownership:gained` / `ownership:lost` events derived from `resource:migrated`. Use this as the entry point for ownership-style workloads (room ownership, presence sharding). See `examples/room-ownership/`.
- Types: `RebalanceManagerConfig`, `RebalanceReason`, `OwnershipChangePayload`

### Multi-AZ topology (P1)
- `ZoneTopology` — the canonical zone query surface for multi-AZ deployments. Provides `getLocalZone()`, `getAllZones()`, `getMinZonesForQuorum()`, `getZoneFor(nodeId)`, `getNodesInZone(zone)`, `getZoneState(zone)`, `getHealthyZones()`, `isMultiAz()`, and emits `'zone-state-changed'` events on `healthy ↔ degraded ↔ down` transitions.
- `TopologyConfig` — type for the `BootstrapConfig.topology` block: `{ mode: 'single-az' | 'multi-az'; localZone?; expectedZones?; minZonesForQuorum?; allowExtraZones? }`.
- `ZoneState` — `'healthy' | 'degraded' | 'down'`.

**Configuration.** Pass `topology` on `BootstrapConfig`:

```ts
const config = BootstrapConfig.create({
  seedNodes: [/* ... */],
  topology: {
    mode: 'multi-az',
    localZone: 'az-a',
    expectedZones: ['az-a', 'az-b', 'az-c'],
    // minZonesForQuorum defaults to floor(N/2)+1; explicit override allowed
    // allowExtraZones defaults to false; set true during rolling AZ-set deploys
  },
});
```

Single-AZ deployments are unchanged — omit `topology` (or pass `mode: 'single-az'`). Validation (multi-AZ): `localZone` must be in `expectedZones`; `expectedZones` must list ≥2 zones with no duplicates; 2-zone configs warn loudly when `enableLogging` is on. `ClusterManager.getZone()` returns the local zone; `ClusterManager.validateIncomingMembership()` drops gossip records that violate the zone contract.

`ZoneTopology` is wired into the `RaftClusterHarness` test harness via the `topology` option (per-zone `{ 'az-a': [0,1,2], ... }` or per-node `{ 0: 'az-a', ... }` form). See `docs/specs/multi-az/phases/P1-topology-foundation.md` for the full design rationale.

### Application framework
- `ApplicationModule` — base class for pluggable modules
- `ApplicationRegistry` — module lifecycle host

**Module template.** `examples/chat/src/ChatApplicationModule.ts` is the annotated reference for third-party module authors — read it before subclassing `ApplicationModule`. **Cross-module events:** modules share an `EventBus`; use `<module-name>.<event-name>` topic prefixes ([`INTEGRATION.md` §8b.1](./INTEGRATION.md#8b1-cross-module-event-routing)). **Wire format:** no built-in versioning; rolling deploys must keep payloads compatible ([`INTEGRATION.md` §8b.2](./INTEGRATION.md#8b2-wire-format-versioning-limitation)).

### Transport
- `Transport` — base class
- `GossipMessage`, `GossipBackoff` — gossip-layer wire protocol
- `MessageCache` — dedupe / replay-protection cache
- `Encryption` — at-rest / in-transit helpers

### Persistence
- `StateStore`, `WriteAheadLog`, `BroadcastBuffer`
- `UnifiedPersistenceFactory`, `createPersistenceLayer`
- `WALWriterImpl`, `WALReaderImpl`, `WALFileImpl`, `WALCoordinatorImpl`
- `InMemorySnapshotVersionStore`, `WALSnapshotVersionStore`
- `atomicWriteFile`, `fsyncFile` — atomicity helpers
- Types: `PersistenceLayer`, `StateStoreConfig`, `WALEntry`, `EntityUpdate`, `WALConfig`, `WALWriter`, `WALReader`, `WALFile`, `WALCoordinator`, `SnapshotEntry`, `SnapshotType`, `StoreSnapshotConfig` (preferred; `StoreSnapshotOptions` retained as soft-`@deprecated` alias), `ISnapshotVersionStore`

**File-layout convention.** Use `<dataDir>/wal/<nodeId>.log` — see [`INTEGRATION.md` §8a.1](./INTEGRATION.md#8a1-file-layout-convention). **fsync error propagation:** synchronous publish-path errors propagate via `EventBus.publish()` rejection; background-sync errors are logged but swallowed — see [`INTEGRATION.md` §8a.2](./INTEGRATION.md#8a2-fsync-failure-semantics).

### Metrics
- `MetricsTracker`, `MetricsExporter`, `MetricsRegistry`
- `PrometheusHttpExporter` — minimal HTTP server serving a Prometheus scrape endpoint; configurable `port`, `host`, `path` (default `/metrics`)
- Types: `MetricLabels`, `MetricSample`, `HistogramSnapshot`, `RegistrySnapshot`, `PrometheusHttpExporterOptions`

**Recommended labels.** `MetricsRegistry` accepts `defaultLabels` at construction. For multi-service deployments use `service`, `node_id`, `cluster_id` — see [`INTEGRATION.md` §8.1](./INTEGRATION.md#81-recommended-prometheus-labels).

**Histogram semantics.** `Histogram` is a fixed-size ring buffer (default 1000 observations), not a time-windowed sliding histogram. No bucket boundaries — percentiles are computed by sorting retained samples. Override per-histogram via `metrics.histogram(name, labels, maxObservations)`. See [`INTEGRATION.md` §8.2](./INTEGRATION.md#82-histogram-semantics) for when p99 is reliable vs. dominated by stale data.

### Diagnostics
- `DiagnosticTool` — health checks, slow-path probes
- `ChaosInjector` — fault injection for testing

### Identity
- `NodeMetadata`, `KeyManager`

### Connections
- `Connection`, `ConnectionManager`, `ConnectionRegistry`, `Session`

### Common
- `Node` — base node class wrapped by `NodeHandle`
- `RateLimiter` — token-bucket per-key limiter
- `LifecycleAware` — `start()` / `stop()` / `isStarted()` contract
- Errors: `CoreError`, `NotStartedError`, `AlreadyStartedError`, `ConflictError`, `CoreTimeoutError`, `EntityNotFoundError`, `EntityAlreadyExistsError`, `MetricConflictError`, `NotOwnedByNodeError`

### Configuration & service discovery
- `ConfigManager`, `ConfigValidationError`, `UnknownConfigKeyError`
- `ServiceRegistry`, `UnknownServiceError`
- Types: `ConfigValidator`, `ConfigKeyDefinition`, `ConfigChangeEvent`, `ConfigManagerConfig`, `ServiceEndpoint`, `SelectionStrategy`, `ServiceRegistryConfig`

### Bootstrap
- `BootstrapConfig` — seed-node and join configuration
- `GossipStrategy` — gossip cadence and fanout
- `FailureDetector` — phi-accrual failure detector

---

## `distributed-core/frontdoor`

Ergonomic factories and their handles. The smallest entrypoint for most consumers.

| Export | Kind | Purpose |
|---|---|---|
| `createNode` | factory | Boot a single node with all subsystems |
| `createCluster` | factory | Boot N nodes in one process |
| `createAgent` | factory | Node + range coordinator with user-supplied `RangeHandler` |
| `NodeHandle` | class | Returned by `createNode`; exposes `getCluster`, `getRouter`, `getPubSub`, `getPresence`, `getChannels`, `getConnections`, `getMemberCount`, `start`, `stop` |
| `ClusterHandle` | class | Returned by `createCluster`; holds `nodes`, `start`, `stop` |
| `AgentHandle` | class | Returned by `createAgent`; exposes coordinator and node access |
| `DEFAULT_NODE_OPTIONS` | const | The defaults `createNode` merges over |
| `createTransport` | helper | Construct a transport from a string spec — for hand-rolled wiring |
| `resolveBootstrapConfig` | helper | Translate `NodeConfig` into `BootstrapConfig` |
| `NodeConfig` | type | See `INTEGRATION.md` §3a. (Legacy `NodeOptions` is a soft-`@deprecated` alias.) |
| `ClusterFactoryConfig` | type | See `INTEGRATION.md` §3b. (Legacy `ClusterOptions` is a soft-`@deprecated` alias. Named `ClusterFactoryConfig` to avoid collision with the `Cluster`-facade `ClusterConfig`.) |
| `AgentConfig` | type | Extends `NodeConfig` with `coordinator`, `ringId`, `rangeHandler`, `coordinatorConfig`. (Legacy `AgentOptions` is a soft-`@deprecated` alias.) |

---

## `distributed-core/gateway`

Real-time gateway primitives. Re-exports the entirety of: `pubsub`, `presence`, `channel`, `queue`, `eviction`, `coalescing`, `state`, `backpressure`, plus `MessageRouter`.

Key surfaces:

| Domain | Headline exports |
|---|---|
| `pubsub` | `PubSubManager`, `SignedPubSubManager`, `RedisPubSubManager` (and the in-memory default) — topic-based publish/subscribe |
| `presence` | `PresenceManager` — track which clients are connected to which node |
| `channel` | `ChannelManager` — room/channel membership and broadcast |
| `queue` | `DurableQueueManager` — at-least-once durable queue with ack semantics |
| `routing` | `MessageRouter`, `MessageRouterStats` — gateway-level message dispatch |
| `eviction` | `EvictionTimer` and helpers — idle-resource eviction |
| `coalescing` | Update coalescing for chatty event streams |
| `state` | `SharedStateManager` — cross-node state sync over PubSub |
| `backpressure` | `BackpressureController` — per-key queues with drop policies |

Use this entrypoint when building a real-time gateway (chat, presence, live updates, broadcast) on top of distributed-core.

---

## `distributed-core/routing`

Resource ownership, placement, and request forwarding.

| Export | Kind | Purpose |
|---|---|---|
| `ResourceRouter` | class | "Which node owns X?" + claim/release/transfer |
| `ResourceRouterFactory` | factory | Construct a router with sensible defaults |
| `ResourceRouterSyncAdapter` | class | Router-specific sync adapter (legacy; prefer `EntityRegistrySyncAdapter`) |
| `AutoReclaimPolicy` | class | Reclaim orphaned resources with jitter on node failure |
| `RebalancePolicy` | class | Rebalance ownership across alive nodes on membership change |
| `ConsistentHashRing` | class | Reusable consistent-hash data structure |
| `ClusterRouting` | class | High-level routing helper combining membership and hashing |
| `LocalPlacement` | strategy | Always claim on the local node |
| `HashPlacement` | strategy | Consistent hash of resource id across alive nodes |
| `LeastLoadedPlacement` | strategy | Assign to node with fewest owned resources |
| `RandomPlacement` | strategy | Random alive node |
| `ForwardingRouter` | class | Forward a call to the owning node; throws `LocalResourceError` if local |
| `HttpForwardingTransport` | class | Default HTTP transport for `ForwardingRouter` |
| `HttpsForwardingTransport` | class | TLS variant with shared `HttpsAgent` (mTLS-capable) |
| `ForwardingServer` | class | HTTP server that receives forwarded calls and verifies ownership |
| `HttpsForwardingServer` | class | TLS variant of `ForwardingServer` |
| `LocalResourceError` | error | Thrown when the resource is owned locally — handle inline |
| `UnroutableResourceError` | error | Thrown when no alive node owns the resource |
| `MisdirectedError` | error | Thrown server-side when a request lands on the wrong owner |
| `ForwardingTimeoutError` | error | Forwarding timeout (extends `CoreError`). Replaces the deprecated `TimeoutError` alias (removed in v0.4.0). |
| Types | — | `RouteTarget`, `ResourceHandle`, `ClaimConfig` (preferred; `ClaimOptions` retained as soft-`@deprecated` alias), `ResourceRouterConfig`, `PlacementStrategy`, `ResourceRouterSyncAdapterConfig`, `AutoReclaimPolicyConfig`, `RebalancePolicyConfig`, `RebalanceTrigger`, `ForwardingTransport`, `ForwardingRouterConfig`, `HttpForwardingTransportConfig`, `ForwardingServerConfig`, `ForwardingHandler`, `HttpsForwardingTransportConfig`, `HttpsForwardingServerConfig` |

---

## `distributed-core/applications/pipeline`

Pipeline application module — chained step execution with cluster-aware placement.

| Export | Kind | Purpose |
|---|---|---|
| `PipelineModule` | class | `ApplicationModule` implementation; mount on a Node |
| `PipelineExecutor` | class | Runs a pipeline definition |
| `LLMClient` | class | Abstraction for LLM-backed pipeline steps |
| Types | — | All exports from `./types`: `PipelineDefinition`, `PipelineStep`, `PipelineRun`, etc. |

See `examples/pipelines` for an end-to-end run.

---

## `distributed-core/testing`

Test-only fixtures. List under `devDependencies` — these pull no production-runtime cost. See `INTEGRATION.md` §8c for usage.

| Export | Kind | Purpose |
|---|---|---|
| `FixtureCluster` | class | Wraps `createCluster()` for tests. Adds `waitForConvergence(timeoutMs?)`, `kill(nodeIndex)`, `allReady()`. Defaults to in-memory transport, size 3, suppressed logging. |
| `FixtureEventBus` | class | Wraps `EventBus` over an in-memory PubSub. Adds `waitForMessage(topic, predicate, timeoutMs?)`, `allReceived(topic)`. |
| `FixtureLLMClient` | class | Re-exported from the pipeline module. Deterministic test double for `LLMClient`. |

All three implement `LifecycleAware` — `await fixture.stop()` in `afterEach` is the only teardown needed.

---

## How to read this together with TypeDoc

This document tells you **what exists and when to reach for it**. TypeDoc tells you **the exact signature** of each export. Workflow:

1. Skim this file or `INTEGRATION.md` to find the right export.
2. `npm run docs:api && open docs/api/index.html`.
3. Search for the export by name to see its constructor, methods, parameters, and JSDoc.

The TypeDoc output is generated from the same TypeScript sources you `import` from, so it never drifts from reality. These two markdown files do drift — when in doubt, trust TypeDoc.
