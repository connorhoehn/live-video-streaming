# Cluster Introspection

`ClusterIntrospection` provides real-time observability into a running cluster:
health ratios, zone topology, gossip/heartbeat performance, membership stability,
and a local registry of "logical services" (e.g. chat rooms, game sessions, transcoder
slots) that run on this node. It is exposed as `cluster.introspection` on the
`Cluster` facade.

## When to use

| Scenario | Guidance |
|---|---|
| Status / health endpoint for ops dashboards | `getClusterHealth()` — alive/suspect/dead counts, health ratio |
| Zone topology breakdown | `getTopology()` — per-zone and per-region node counts |
| Gossip rate and failure-detection latency | `getPerformanceMetrics()` — live snapshot |
| Membership churn alert | `getStabilityMetrics().churnRate` — membership changes per minute |
| Local logical-service registry (rooms, sessions) | `registerLogicalService` / `updateLogicalService` |
| Subscribe to live changes | `on('metrics-updated', ...)`, `on('health-changed', ...)` |
| Pre-flight: can we tolerate N more failures? | `canHandleFailures(n)` |

## Accessing the introspection surface

`ClusterIntrospection` is wired automatically by `createCluster()` and
accessible via the cluster handle:

```ts
import { createCluster } from 'distributed-core';

const cluster = await createCluster({ /* ... */ });
const intro = cluster.introspection;
```

`ClusterIntrospection` also extends `EventEmitter` and can be wired directly
when building a custom cluster context via `IClusterManagerContext`.

## Health

```ts
const health = intro.getClusterHealth();
// {
//   totalNodes: 5,
//   aliveNodes: 4,
//   suspectNodes: 1,
//   deadNodes: 0,
//   healthRatio: 0.8,         // alive / total
//   isHealthy: true,          // alive >= ceil(total * 0.5)
//   ringCoverage: 1.0,
//   partitionCount: 0,        // heuristic — 0 when alive >= majority
// }
```

`isHealthy` is true when at least a majority of known nodes are alive.
`partitionCount` is a heuristic: non-zero when alive nodes are below majority
OR when all alive nodes share a single zone while others exist (zone-split
indicator).

## Topology

```ts
const topo = intro.getTopology();
// {
//   totalAliveNodes: 4,
//   rings: [{ nodeId: 'n1', virtualNodes: 100 }, ...],
//   zones: { 'us-east-1a': 2, 'us-east-1b': 2 },
//   regions: { 'us-east-1': 4 },
//   averageLoadBalance: 0.4,   // heuristic — 1.0 at ~10 nodes
//   replicationFactor: 3,
// }
```

Zone and region counts are derived from the `metadata.zone` and
`metadata.region` fields of alive membership entries. Nodes without zone
metadata appear under `'unknown'`.

## Metadata

```ts
const meta = intro.getMetadata();
// {
//   nodeCount: 4,
//   roles: ['api', 'worker'],           // unique roles from alive nodes
//   tags: { tier: ['hot', 'warm'] },    // tag keys → unique values
//   version: 7,                         // local node version
//   clusterId: 'a3f9bc12',              // deterministic hash of sorted node IDs
//   created: 1715021234567,
// }
```

`clusterId` changes whenever the alive membership set changes — use it to
detect cluster reconvergence rather than as a stable identifier.

## Performance metrics

```ts
// Latest snapshot (collected every 5 seconds by the background tracker)
const perf = intro.getPerformanceMetrics();
// {
//   membershipSize: 4,
//   gossipRate: 3.0,               // fan-out per second (up to 3 peers / gossipInterval)
//   failureDetectionLatency: 3000, // configured failureTimeout (ms)
//   averageHeartbeatInterval: 1000,
//   messageRate: 0.4,              // delta(connectedPeers) / 5s
//   messageLatency: 12.5,          // mean RTT from failure detector (ms)
//   networkThroughput: 409.6,      // messageRate * 1024 bytes (estimate)
//   timestamp: 1715021240000,
// }

// All snapshots since tracking started (up to 100)
const history = intro.getPerformanceHistory();
```

## Stability metrics

```ts
const stability = intro.getStabilityMetrics();
// {
//   churnRate: 2,              // membership changes in the last 60 seconds
//   partitionCount: 0,
//   averageUptime: 3_612_000,  // mean ms-since-lastSeen across alive nodes
//   membershipStability: 0.9,  // 0..1; 1 = no churn in tracking window
// }
```

Alert on `churnRate > 0` sustained for multiple minutes — it indicates
rolling restarts, network instability, or a GC pause triggering
failure-detector timeouts.

## Failure tolerance probe

```ts
// Can we lose 2 more nodes without dropping below majority?
const safe = intro.canHandleFailures(2);
// true → alive - 2 >= ceil(alive / 2)
```

Use before intentional drain operations to verify quorum safety.

## Full cluster state snapshot

```ts
const state = intro.getCurrentState();
// {
//   health: ClusterHealth,
//   topology: ClusterTopology,
//   metadata: ClusterMetadata,
//   performance: PerformanceMetrics,
//   logicalServices: LogicalService[],
//   lastUpdated: 1715021244000,
// }
```

`getCurrentState()` composes all sub-queries into one object — suitable for
a single JSON response behind a `/cluster/status` endpoint.

## Logical service registry

Register application-level entities (rooms, game sessions, transcoder slots)
that run on this node. The registry is node-local; it does NOT propagate to
peers via gossip — use `EntityRegistry` or `ServiceRegistry` for cluster-wide
service data.

```ts
// Register
intro.registerLogicalService({
  id: 'room:42',
  type: 'chat-room',
  nodeId: cluster.localNodeId,
  metadata: { name: 'Engineering', capacity: 50 },
  stats: { messageCount: 0, activeUsers: 0 },
  lastUpdated: Date.now(),
  conflictPolicy: 'last-writer-wins',  // optional
});

// Update stats (increments internal version + vector clock)
intro.updateLogicalService('room:42', { messageCount: 17, activeUsers: 3 });

// Update stats + metadata simultaneously
intro.updateLogicalService('room:42', { messageCount: 18 }, { capacity: 100 });

// Query
const all = intro.getLogicalServices();
const rooms = intro.getLogicalServicesByType('chat-room');
const mine = intro.getLogicalServicesByNode(cluster.localNodeId);

// Unregister
intro.unregisterLogicalService('room:42');
```

Each logical service carries a monotonic `version`, a `checksum`, and a
`vectorClock` for anti-entropy purposes. These fields are maintained
automatically by `updateLogicalService`.

## Events

```ts
// Performance snapshot — fires every 5 seconds
intro.on('metrics-updated', (metrics: PerformanceMetrics) => {
  dashboard.update(metrics);
});

// Full state — fires alongside metrics-updated
intro.on('state-changed', (state: ClusterState) => { });

// Membership change (member joined or left)
intro.on('health-changed', (health: ClusterHealth) => {
  if (!health.isHealthy) alertOncall('cluster-unhealthy', health);
});

// Membership change (alive count or zone distribution changed)
intro.on('topology-changed', (topology: ClusterTopology) => { });

// Logical service events
intro.on('service-registered', (service: LogicalService) => { });
intro.on('service-updated', (service: LogicalService) => { });
intro.on('service-unregistered', (service: LogicalService) => { });
```

## Lifecycle

```ts
// startTracking() is called automatically by the cluster when it starts.
// Call destroy() if you need to stop the background timer manually:
intro.destroy();
// → clears the 5-second metrics interval and removes all EventEmitter listeners
```

The metrics interval is `.unref()`d — it does not prevent the process from
exiting.

## Operational notes

- **Node-local only.** `ClusterIntrospection` reads from the local
  `membership` table and `failureDetector`. It does not make network calls.
  Remote nodes' introspection data is not aggregated automatically.
- **Performance metrics are sampled, not streamed.** The background interval
  fires every 5 seconds; `getPerformanceMetrics()` returns the most recent
  sample. Call `getCurrentState()` if you need all sub-metrics atomically.
- **`clusterId` is not stable.** It is computed from the current alive
  membership and changes on any join/leave. Do not store it as a durable
  identifier.
- **`logicalServices` are in-process state.** They disappear on process
  restart. For durable cluster-wide service tracking use `ServiceRegistry`
  (backed by `EntityRegistry` gossip).
- **`partitionCount` is a heuristic.** It detects majority-loss and
  single-zone splits; it cannot detect asymmetric network partitions where
  both sides believe they have majority. Treat it as an early-warning signal,
  not a definitive partition detector.
