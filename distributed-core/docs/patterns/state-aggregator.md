# State Aggregator

`StateAggregator` collects `ClusterState` snapshots from every live node via
transport messages and merges them into a single `AggregatedClusterState`. It is
the building block for cluster-wide monitoring dashboards, partition detection,
and optional anti-entropy conflict resolution.

## When to use

| Scenario | Guidance |
|---|---|
| Dashboard showing state from all nodes simultaneously | `collectClusterState()` — fan-out to all ALIVE peers |
| Ensure view is not stale before serving | `getConsistentView()` — refreshes if older than `maxStaleTime` |
| Detect network partitions via quorum analysis | `detectPartitions()` → `PartitionInfo` |
| Find divergent logical-service state across nodes | `detectConflicts()` → `StateConflict[]` |
| Auto-resolve divergence using a strategy | `configureConflictDetection({ autoResolve: true })` |
| Manual conflict resolution at the operator level | `manualResolveConflict(serviceId, resolution)` |

## Construction

```ts
import { StateAggregator } from 'distributed-core';
import type { StateAggregatorConfig } from 'distributed-core';

const aggregator = new StateAggregator(clusterManager, {
  collectionTimeout: 5_000,        // wait up to 5s for node responses (default)
  minQuorumSize: 3,                // minimum nodes needed for a consistent view (default: ceil(n/2))
  enableConsistencyChecks: true,   // default
  maxStaleTime: 30_000,            // consider data stale after 30s (default)
  aggregationInterval: 10_000,     // periodic collection every 10s (default)

  // Conflict detection (off by default)
  enableConflictDetection: false,
  autoResolve: false,
  conflictDetectionInterval: 30_000,

  // Conflict resolution
  enableResolution: false,
  resolutionTimeout: 10_000,
});
```

## Lifecycle

```ts
aggregator.start();
// → starts the periodic aggregation timer and message listener

aggregator.stop();
// → stops all timers, clears in-flight collections, removes listeners
```

## Collecting cluster state

```ts
// Fan out to all ALIVE peers, wait up to collectionTimeout, merge responses
const state = await aggregator.collectClusterState();
// {
//   clusterHealth: ClusterHealth,
//   nodeStates: Map<string, ClusterState>,   // per-node snapshots
//   aggregatedServices: LogicalService[],
//   aggregatedMetrics: PerformanceMetrics,
//   consistencyScore: number,   // 0..1
//   partitionInfo: PartitionInfo,
//   timestamp: number,
// }

// Get the last collected snapshot (null if never collected)
const last = aggregator.getLastAggregatedState();

// Get a fresh view if the last one is stale (> maxStaleTime old)
const fresh = await aggregator.getConsistentView();
```

## Partition detection

```ts
// Does not trigger a collection — analyzes the last known state
const partitions = aggregator.detectPartitions();
// {
//   isPartitioned: false,
//   partitionCount: 1,
//   largestPartitionSize: 5,
//   unreachableNodes: [],
//   lastPartitionDetected: undefined,
// }

// Probe whether last state is too old to trust
const stale = aggregator.isStale();  // true if older than maxStaleTime

// Refresh only if stale
const state = await aggregator.refreshIfStale();
```

## Conflict detection

```ts
// Detect divergent logical-service state across nodes
const conflicts = await aggregator.detectConflicts();
// → StateConflict[] — services where different nodes disagree

// Or pass a pre-collected state to avoid a redundant fan-out
const state = await aggregator.collectClusterState();
const conflicts = await aggregator.detectConflicts(state);
```

Each `StateConflict` has:
```ts
{
  serviceId: string,
  conflictType: 'version' | 'stats' | 'metadata' | 'missing',
  nodes: string[],              // nodes that disagree
  values: Map<string, any>,     // per-node observed values
  resolutionStrategy: string,
  severity: 'low' | 'medium' | 'high',
}
```

## Conflict resolution

```ts
// Preview what resolution would produce — no changes applied
const preview = aggregator.previewConflictResolution(conflicts);

// Apply resolution with the default or a named strategy
const results = await aggregator.resolveConflicts(conflicts);
// or pick a specific strategy:
const results = await aggregator.resolveConflicts(conflicts, 'last-writer-wins');

// Manual override for a single conflict
const result = await aggregator.manualResolveConflict('room:42', {
  version: 7,
  stats: { messageCount: 200 },
  metadata: { name: 'Lobby' },
});

// Access the underlying StateReconciler for advanced control
const reconciler = aggregator.getReconciler();

// Audit log of past resolutions
const history = aggregator.getResolutionHistory(50);  // last 50 entries
```

## Enabling automatic conflict detection

```ts
aggregator.configureConflictDetection({
  enableConflictDetection: true,
  autoResolve: true,
  conflictDetectionInterval: 30_000,
  enableResolution: true,
  resolutionTimeout: 10_000,
});
```

With `autoResolve: true`, the aggregator runs `detectConflicts` on each
periodic collection and calls `resolveConflicts` automatically. Errors are
emitted as `'auto-resolution-failed'`.

## Events

```ts
aggregator.on('started', () => { });
aggregator.on('stopped', () => { });

// Fires after every collectClusterState() completes
aggregator.on('state-aggregated', (state: AggregatedClusterState) => {
  dashboard.update(state);
});

// Node failed to respond within collectionTimeout
aggregator.on('node-collection-failed', ({ nodeId, error }) => {
  logger.warn('could not collect state from node', { nodeId, error });
});

// Conflicts found during periodic detection
aggregator.on('conflicts-detected', (conflicts: StateConflict[]) => {
  alerting.fire('state-divergence', { count: conflicts.length });
});

aggregator.on('conflicts-resolved', (results) => { });
aggregator.on('auto-resolution-failed', ({ conflicts, error }) => { });
aggregator.on('manual-resolution', (result) => { });
aggregator.on('manual-resolution-failed', ({ conflict, strategy, error }) => { });
aggregator.on('resolution-error', ({ conflicts, error }) => { });
aggregator.on('aggregation-error', (error) => { });
aggregator.on('conflict-detection-error', (error) => { });
```

## Operational notes

- **Collection is a point-in-time fan-out.** `collectClusterState()` fans out
  to all ALIVE peers at call time and waits `collectionTimeout` ms. Nodes that
  join or leave mid-collection may be missed; call again if you need a fresh
  view after a membership change.
- **`minQuorumSize` gates `getConsistentView`.** If fewer than `minQuorumSize`
  nodes respond, `getConsistentView` returns the partial result but sets a low
  `consistencyScore`. Check this score before serving the view to clients.
- **Conflict detection is disabled by default.** The conflict detection loop
  adds periodic fan-out traffic. Only enable it when you are actively tracking
  logical-service divergence across nodes.
- **State messages travel over the cluster transport.** Each node must have its
  `ClusterIntrospection` running and responding to state-collection requests.
  `StateAggregator` is a read-only aggregator — it does not push state to peers.
- **`stop()` cancels in-flight collections.** Any pending `collectClusterState()`
  call resolves with whatever responses arrived before `stop()` was called.
