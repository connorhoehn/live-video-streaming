# distributed-core Examples

Example applications demonstrating the core primitives of the distributed-core library.

## Prerequisites

Build the library from the repository root before running any example:

```bash
npm run build
```

## Examples

### 1. kv-database (Key-Value Store)

Demonstrates RangeCoordinator, RangeHandler, and StateStore for a distributed key-value database with consistent hash routing.

```bash
cd examples/kv-database
npm install
npx ts-node src/index.ts
npm test
```

### 2. queue-worker (Distributed Task Queue)

Demonstrates RangeCoordinator for work partitioning where each range acts as a task queue partition with ENQUEUE, DEQUEUE, and ACK operations.

```bash
cd examples/queue-worker
npm install
npx ts-node src/index.ts
npm test
```

### 3. api-server (HTTP-like API Cluster)

Demonstrates the Node class with Router, ConnectionManager, and message handlers for HTTP-like route handling across a cluster.

```bash
cd examples/api-server
npm install
npx ts-node src/index.ts
npm test
```

### 4. management-agent (Cluster Management Dashboard)

Demonstrates DiagnosticTool, MetricsTracker, and ChaosInjector for cluster monitoring, health dashboards, and fault injection experiments.

```bash
cd examples/management-agent
npm install
npx ts-node src/index.ts
npm test
```

### 5. cluster-collab (Collaborative Counter)

The canonical multi-node demonstration. Multiple clients connect to one of three
in-process nodes; each counter is owned by exactly one node; ownership propagates
via `EntityRegistrySyncAdapter` over an in-memory PubSub bus; when a node dies its
counters are automatically reclaimed by surviving nodes via `AutoReclaimPolicy`.
Composes nine primitives: `EntityRegistry`, `EntityRegistrySyncAdapter`,
`ResourceRouter`, `DistributedSession`, `SharedStateManager`, `AutoReclaimPolicy`,
`ConnectionRegistry`, `EventBus`, and `MetricsRegistry`. Completes in ~4 seconds
and prints a timestamped human-readable trace of every phase (startup, client
connect, updates, node kill, reclaim, final metrics snapshot).

```bash
tsx examples/cluster-collab/run.ts
```

### 6. live-video (Streaming Workload Stub)

A realistic stub of a live-video SFU (Selective Forwarding Unit) built entirely
from distributed-core primitives — no real WebRTC or video frames. Timer-driven
"media telemetry" packets exercise `BackpressureController` at ~100 Hz per
simulated client. Composes twelve primitives: `ResourceRouter`,
`DistributedSession`, `SharedStateManager`, `AutoReclaimPolicy`,
`ConnectionRegistry`, `DistributedLock`, `ClusterLeaderElection`, `EventBus`,
`MetricsRegistry`, `BackpressureController`, `EntityRegistrySyncAdapter`, and a
domain `TranscoderLock` wrapper. Demonstrates that exclusive ownership, high-
frequency writes, and hard failover all compose from the same primitives as the
CRDT-friendly cluster-collab example without modification to any primitive.
Completes in ~6 seconds and exits 0.

```bash
tsx examples/live-video/run.ts
```

### 7. room-ownership (CRDT ownership + RebalanceManager)

Three-node single-process demo of exclusive room ownership using `CrdtEntityRegistry`
(LWW + tombstones), `ResourceRouter`, `RebalanceManager`, and `AutoReclaimPolicy`.
The primary integration target for the websocket-gateway consumer.

```bash
tsx examples/room-ownership/run.ts
```

### 8. room-ownership-raft (Raft consensus variant)

Strongly-consistent counterpart to `room-ownership`. All writes route through the
Raft leader so ownership changes are linearisable. Use this when you need CP
semantics at the cost of partition availability.

```bash
tsx examples/room-ownership-raft/run.ts
```

### 9. cluster-collab-raft (Raft entity management)

Raft-consensus counterpart to `cluster-collab`. Routes all entity writes through
the Raft leader (linearisable), demonstrating `RaftEntityRegistry` vs the
CRDT-based `EntityRegistrySyncAdapter` in the base example.

```bash
tsx examples/cluster-collab-raft/run.ts
```

### 10. consumer-group (ConsumerGroup hello-world)

Minimal 3-worker consumer-group lifecycle using `InMemoryConsumerGroup`. Shows the
canonical `ConsumerGroup ← Assignor + OffsetStore + Metrics` wiring.

```bash
cd examples/consumer-group
npm install
npm run start
```

### 11. pipelines (PipelineModule trigger + watch)

Bootstraps a 3-node cluster, triggers one pipeline run on node-0, and streams
every event to stdout. Demonstrates `PipelineModule`, `EventBus`, and the full
pipeline event lifecycle.

```bash
npx ts-node examples/pipelines/trigger-and-watch.ts
```

### 12. chat (ApplicationModule contract example)

Full chat-room system built as an `ApplicationModule`. Demonstrates lifecycle
hooks, resource type registration, CRUD with rollback-on-failure, and
observability. `ChatTopologyManager` tracks room distribution; `ChatRoomCoordinator`
manages creation, routing, presence, and subscriptions.

```bash
cd examples/chat
npm install
npx ts-node src/index.ts
```

### 13. cluster-multinode (Real two-process TCP cluster)

Two-process cluster over TCP (WebSocket also supported). Unlike the in-memory
examples, both processes run in separate terminals and communicate over the
network — the closest to a real deployment.

```bash
# Terminal 1
npx ts-node examples/cluster-multinode/run.ts node-a
# Terminal 2
npx ts-node examples/cluster-multinode/run.ts node-b
```

### 14. cluster-facade (Memory vs Raft side-by-side)

Boots two clusters in the same process — one memory-backed and one Raft-backed —
to compare CRDT eventual consistency vs Raft linearisability directly.

```bash
tsx examples/cluster-facade/run.ts
```

### 15. cluster-redis (RedisPubSubManager wiring)

Minimum wiring for `RedisPubSubManager`. Requires a running Redis instance.
Shows how to swap the default in-memory PubSub for a Redis-backed one.

```bash
tsx examples/cluster-redis/run.ts
```

---

## Shared Utilities

The `shared/` directory contains helpers used across examples:

- **cluster-helper.ts** -- factory functions for creating in-memory example clusters
- **logger.ts** -- simple console logger with timestamps and labels

## Architecture Notes

- Most examples use `in-memory` transport (single-process demos)
- `cluster-multinode` and `cluster-redis` require external processes / services
- All imports use `'distributed-core'` to prove the package boundary
- Each example is self-contained and runnable standalone
