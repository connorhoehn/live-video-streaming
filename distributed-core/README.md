# distributed-core

A TypeScript kernel for cluster-coordinated applications — locks, leader election, session ownership, cross-node state sync, and more, all composable over any PubSub transport.

## What is this?

distributed-core is a modular library of distributed systems primitives for Node.js applications that need to coordinate across multiple processes or machines. It provides the building blocks — resource ownership, distributed locking, session management, failure detection cleanup, and event buses — without imposing a framework or application structure.

The central abstraction is `EntityRegistry`: a local map of "who owns what." A single `EntityRegistrySyncAdapter` wires that registry over PubSub, making every primitive built on top of it automatically cluster-aware. Applications pick the primitives they need and compose them; the library makes no assumptions about your transport, storage, or business logic.

This is a research kernel and pre-production library. The primitives are tested and composable but have documented limitations under network partition (see `docs/ARCHITECTURE.md`).

## Quick start

The fastest path is the `Cluster.create()` facade — it wires the 6-7 primitives every consumer otherwise composes by hand (registry, sync adapter, cluster manager, router, lock, failure detector, peer messaging) behind one declarative config:

```typescript
import { Cluster } from 'distributed-core';

const cluster = await Cluster.create({
  nodeId: 'node-A',
  topic: 'entities',                           // pubsub topic for cross-node sync
  pubsub: { type: 'memory' },                  // 'memory' | 'redis'
  registry: { type: 'memory' },                // 'memory' | 'wal' | 'crdt' | 'raft'
  // transport: { type: 'tcp', port: 8001 },   // optional — for real multi-node
});
await cluster.start();

// Every primitive is reachable via the facade:
const lock = await cluster.lock.acquire('migration', { ttlMs: 5000 });
try { /* …critical section… */ } finally { await lock.release(); }

// Group leader election — lazy, per-group:
const election = cluster.election('writers');
await election.start();
election.on('elected', () => console.log('node-A is leader'));

// Direct access to underlying primitives if you need to drop down a level:
cluster.router        // ResourceRouter
cluster.registry      // EntityRegistry
cluster.pubsub        // PubSubManager
cluster.peer          // PeerMessaging | null
cluster.failureDetector
```

For lower-level control, you can compose primitives directly:

```typescript
import {
  EntityRegistryFactory,
  EntityRegistrySyncAdapter,
  ResourceRouter,
  DistributedLock,
  ClusterLeaderElection,
} from 'distributed-core';

// pubsub and clusterManager come from Cluster.create() or are constructed separately
// (see docs/patterns/cluster-setup.md for the full wiring)
const registry = EntityRegistryFactory.createMemory('node-A');
const sync = new EntityRegistrySyncAdapter(registry, pubsub, 'node-A', { topic: 'entities' });
const router = new ResourceRouter('node-A', registry, clusterManager);
const lock = new DistributedLock({ registry, localNodeId: 'node-A' });
const election = new ClusterLeaderElection('my-group', 'node-A', lock, router);
```

See `examples/cluster-collab/` for a complete multi-node demonstration including `SharedStateManager`, `EventBus`, and failure handling.

## Primitives

| Primitive | Purpose | Depends on |
|---|---|---|
| `EntityRegistry` (interface) | Per-node ownership map; three implementations: `InMemory`, `WAL`, `CRDT` | — |
| `EntityRegistryFactory` | Create `InMemory`, `WAL`, or `CRDT` registries | — |
| `EntityRegistrySyncAdapter` | Cross-node sync of entity ownership over PubSub | `EntityRegistry` + `PubSubManager` |
| `ResourceRouter` | "Which node owns X?" + claim/release/transfer + placement strategies | `EntityRegistry` + `ClusterManager` |
| `ResourceRouterSyncAdapter` | Router-specific sync adapter (legacy; prefer `EntityRegistrySyncAdapter`) | `ResourceRouter` + `PubSubManager` |
| `AutoReclaimPolicy` | Observe orphaned resources and reclaim with jitter | `ResourceRouter` |
| `DistributedLock` | Local TTL-based mutex backed by `EntityRegistry` | `EntityRegistry` |
| `QuorumDistributedLock` | Majority-ACK cluster-wide lock over PubSub | `PubSubManager` + `ClusterManager` |
| `LeaderElection` | Single-node leader with renewable lease | `DistributedLock` |
| `ClusterLeaderElection` | Cluster-visible leader; publishes ownership via `ResourceRouter` | `DistributedLock` + `ResourceRouter` |
| `DistributedSession` | Owned session containers with idle eviction | `ResourceRouter` + `EvictionTimer` |
| `SharedStateManager` | Cross-node state sync over PubSub with optional snapshot persistence | `DistributedSession` + `PubSubManager` |
| `ConnectionRegistry` | Track which node owns each client connection, with TTL expiry | `EntityRegistry` |
| `ForwardingRouter` | Forward calls to the owning node; throws `LocalResourceError` if local | `ResourceRouter` + `ForwardingTransport` |
| `HttpForwardingTransport` | Default HTTP transport for `ForwardingRouter` (POST `/forward/{id}{path}`) | `ForwardingTransport` interface |
| `ForwardingServer` | HTTP server that receives forwarded calls, verifies ownership, dispatches handler | `ResourceRouter` |
| `FailureDetectorBridge` | On node-failed: emit orphaned resources and expire connections | `FailureDetector` |
| `EventBus` | Typed cluster-wide event bus with optional WAL durability and replay | `PubSubManager` (+optional WAL) |
| `MetricsRegistry` | Counter / Gauge / Histogram with Prometheus-style labels | — |
| `BackpressureController` | Per-key queues with configurable drop policies and optional rate limiting | (optional `RateLimiter`) |
| `RateLimiter` | Token-bucket rate limiter per key | — |
| `WALSnapshotVersionStore` | Durable snapshot store backed by Write-Ahead Log | WAL |
| `SignedPubSubManager` | PubSub wrapper that signs outgoing and verifies incoming messages | `PubSubManager` + `KeyManager` |
| `EntityRegistryBootstrapper` | Snapshot-bootstrap for joining nodes via PubSub request/response; complements `EntityRegistrySyncAdapter` | `EntityRegistry` + `PubSubManager` |
| `PubSubHeartbeatSource` | Self-contained heartbeat driver over PubSub; feeds `FailureDetector` without a manual timer loop | `PubSubManager` + `FailureDetector` |
| `HttpsForwardingTransport` | TLS variant of `HttpForwardingTransport`; shared `HttpsAgent` for connection pooling and mTLS | `ForwardingTransport` interface |
| `HttpsForwardingServer` | TLS variant of `ForwardingServer`; identical wire protocol over HTTPS | `ResourceRouter` |
| `LifecycleAware` | Standard `start()` / `stop()` / `isStarted()` contract implemented by all stateful primitives | — |

#### Messaging + queue toolkit (library-expansion-3, T1–T15)

| Primitive | Purpose | Depends on |
|---|---|---|
| `Envelope<T>` + `wrap(...)` | Canonical message envelope shape — id, traceId, attempt, headers, body | — |
| `BatchedQueue<T>` | In-memory queue with batch enqueue / dequeue and visibility leases | — |
| `DelayedStore<T>` | Time-based release of delayed messages (Kafka-style scheduled delivery) | — |
| `Subscriber<T>` | Push consumer with auto-ack + visibility heartbeat for long-running handlers | `BatchedQueue` |
| `IdempotentProducer<T>` | Dedup by message id within a sliding window | — |
| `InMemoryDeadLetterQueue<T>` | DLQ for poison messages with redrive and inspection helpers | — |
| `QueueInspector<T,L>` (+ `InMemoryQueueInspector`) | Operator-grade introspection over queue state — pagination, stuck-lease detection, summaries | — |
| `OffsetStore` (+ `MeteredOffsetStore`, `FencedOffsetStore`) | Per-(group, partition) committed-offset storage with optional metering and fencing | — |
| `Assignor` (+ `RangeAssignor`, `RoundRobinAssignor`) | Pure deterministic `(members, partitions) → assignment` for consumer groups | — |
| `ConsumerGroup` (+ `InMemoryConsumerGroup`, `RaftConsumerGroup`, `ConsumerGroupStateMachine`) | Kafka-shaped consumer groups: join/leave/heartbeat/rebalance with Raft-replicated state | `Assignor` (+ optional `RaftNode`) |
| `QueueMetrics` + `ConsumerGroupMetrics` | `dc_queue_*` and `dc_consumer_group_*` metric emitters wired to a `MetricsRegistry` | `MetricsRegistry` |
| `QuotaManager` | Per-tenant queue quotas with named-rule enforcement | — |
| `QueueAdmin` | Admin endpoints — purge, pause/resume, list, redrive | — |
| `PauseControl` | Backpressure / pause-resume protocol for subscribers | — |
| `Notifier` + `Replayer` | Pluggable notification + EventBus replay over WAL | (optional WAL) |

#### Cluster, persistence, replication primitives

| Primitive | Purpose | Depends on |
|---|---|---|
| `formatPrometheus(...)` + `PrometheusHttpExporter` | Prometheus-text exposition for `MetricsRegistry` snapshots; bring-your-own HTTP server or use the bundled one | `MetricsRegistry` |
| `LeveledCompactionPolicy`, `SizeTieredCompactionPolicy`, `TimeWindowCompactionPolicy`, `CompactionScheduler` | LSM compaction policies and scheduler — bring your own segment storage | — |
| `KVStore`, `WriteAheadLog`, `TTLStore`, `WALSegmentManager` | Persistence primitives with rotation + replay | — |
| `MerkleSyncer` + `MerkleTree` | Anti-entropy reconciliation for diverging KVStore replicas | `KVStore` |
| `QuorumProtocol`, `quorumFanOut`, `firstWinsAggregator` | Dynamo-style R/W quorum reads + writes with hinted handoff fallback | — |
| `CrossDCReplicator` + `InMemoryCrossDCCursorStore` | Many-to-many ChangeFeed replication between clusters with origin-tag loop prevention | — |
| `RangeCoordinator` + `createClusterNode` | Range-based coordination scaffold (newer cluster-framework entry point) | — |
| `Cluster` facade | Wires the 6-7 primitives every consumer otherwise composes by hand (registry, sync adapter, cluster manager, router, lock, failure detector, peer messaging) | — |

See `docs/API.md` for the full export inventory grouped by subpath, and `docs/patterns/` for composition recipes (job-queue, leader-failover, session-rebalance, etc.).

### Placement strategies

`ResourceRouter` accepts any `PlacementStrategy`. Built-in strategies:

| Strategy | Behaviour |
|---|---|
| `LocalPlacement` | Always claim on the local node (default) |
| `HashPlacement` | Consistent hash of resource ID across alive nodes |
| `LeastLoadedPlacement` | Assign to node with fewest owned resources |
| `RandomPlacement` | Random alive node |

## Installation

distributed-core is consumed via npm git URL pin. See `docs/INTEGRATION.md` for the full integration story (subpath imports, picking an entrypoint, composing primitives).

```jsonc
// In your consumer's package.json
"dependencies": {
  "distributed-core": "github:connorhoehn/distributed-core#v0.12.0"
}
```

For local development on the library itself:

```bash
git clone https://github.com/connorhoehn/distributed-core
cd distributed-core
npm install
npm test
```

## Testing

```bash
npm test                        # unit tests (4,876 cases / 326 suites at v0.14.2)
npm run test:integration        # multi-node integration tests
```

## Status

**Pre-1.0 / Research kernel.** The primitives are well-tested (4,455 test cases across 298 suites at v0.14.0) and the public surface is stabilising, but the library has not been used in production. Known limitations are documented honestly in `docs/ARCHITECTURE.md` — in particular, partition tolerance for `QuorumDistributedLock` and `ClusterLeaderElection` relies on majority-ACK without full consensus; split-brain is possible during network partition.

See `CHANGELOG.md` for what has changed recently and `docs/ROADMAP.md` for current commitments and deferred work.

## Documentation for consumers

External projects integrating `distributed-core`:

- **[docs/INTEGRATION.md](docs/INTEGRATION.md)** — install, subpath imports, picking an entrypoint, composing primitives.
- **[docs/API.md](docs/API.md)** — curated map of every public export, grouped by subpath.
- **[docs/patterns/k8s-deployment.md](docs/patterns/k8s-deployment.md)** — K8s-specific wiring guide: StatefulSet vs Deployment, announceAddress, probe semantics, graceful shutdown, rolling-update strategy.
- **[docs/ROADMAP.md](docs/ROADMAP.md)** — current commitments and gap responses driven by external integrations.
- **TypeDoc reference** — full type signatures of every exported symbol. Generate locally:
  ```bash
  npm run docs:api
  open docs/api/index.html
  ```

### Kubernetes namespace and cross-namespace service discovery

When running on Kubernetes with Tilt, distributed-core deploys to the `distributed-core` namespace. Cross-namespace consumers must use FQDNs to reach distributed-core services:

- **Cluster API**: `cluster-api.distributed-core.svc.cluster.local`
- **Gossip endpoint**: `gossip.distributed-core.svc.cluster.local` (if exposed)
- **KVStore RPC**: `kvstore-rpc.distributed-core.svc.cluster.local` (if exposed)

Short names like `cluster-api` only resolve within the `distributed-core` namespace itself.

### Authentication (breaking change in v0.14.x)

The legacy `TokenManager` / `.dcore-token` bearer token auth scheme is
**deprecated and scheduled for removal**. Kubernetes ServiceAccount token
projection is the replacement:

```bash
# Apply RBAC manifests once
kubectl apply -f deploy/rbac/serviceaccounts.yaml
kubectl apply -f deploy/rbac/dcorectl-samples/read-only.yaml  # or another sample

# Use a projected SA token instead of a static .dcore-token file
TOKEN=$(kubectl create token dcore-dashboard-sa -n distributed-core)
curl -H "Authorization: Bearer $TOKEN" https://dcore-api/api/health
```

Full migration steps: **[docs/migration/auth-v0.x-to-k8s-rbac.md](docs/migration/auth-v0.x-to-k8s-rbac.md)**.

## Contributing

Issues and PRs welcome. The project has no formal contribution guide yet.

## License

See repository for license details.
