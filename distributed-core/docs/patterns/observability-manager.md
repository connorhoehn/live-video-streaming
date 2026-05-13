# Observability Manager

`ObservabilityManager` provides a cluster-wide view of resource topology,
node capacity, performance trends, and scaling recommendations. It wraps
`ResourceTopologyManager` and adds a cached dashboard, geographic analysis,
and time-horizon scaling analysis on top.

## When to use

| Scenario | Guidance |
|---|---|
| Operator dashboard showing cluster health at a glance | `getDashboard()` — cached snapshot updated every 10 s |
| Auto-scaling decision: should we add or remove nodes? | `getScalingAnalysis('1hour')` — includes projected demand |
| Regional hotspot detection | `getGeographicAnalysis()` — per-region breakdown |
| Performance degradation alert | `getPerformanceTrends()` — alerts with severity |
| Register a new resource type with capacity constraints | `registerResource(type, config)` |
| Push live connection/message-rate metrics | `updateResourceMetrics(resourceId, metrics)` |
| Declare node capacity so topology sees it | `registerNodeCapacity(capacity)` |

## Construction

```ts
import { ObservabilityManager } from 'distributed-core';

const obs = new ObservabilityManager(
  resourceTopologyManager,  // ResourceTopologyManager
  clusterManager,           // ClusterManager
  {
    dashboardUpdateIntervalMs: 10_000,  // default: 10s
    maxHistorySize: 100,                // topology snapshots kept for trend analysis (default)
  },
);
```

## Lifecycle

```ts
await obs.start();
// → starts ResourceTopologyManager and dashboard update interval

await obs.stop();
// → stops interval and topology manager
```

The dashboard update timer is `.unref()`d and does not keep the process alive.

## Dashboard

```ts
const dash = await obs.getDashboard();
// {
//   overview: {
//     totalNodes: 5,
//     healthyNodes: 5,
//     totalResources: 312,
//     totalConnections: 4400,
//     messagesPerSecond: 0,   // requires metrics integration
//     averageLatency: 14.2,
//     clusterHealth: 'healthy',  // 'healthy' | 'warning' | 'critical'
//   },
//   regions: {
//     'us-east-1': { nodes: 3, resources: 200, connections: 2600, health: 1.0, latency: 12.0 },
//     'eu-west-1': { nodes: 2, resources: 112, connections: 1800, health: 1.0, latency: 18.4 },
//   },
//   hotspots: { highTrafficResources: [...], overloadedNodes: [...] },
// }
```

`getDashboard()` returns the most recently cached snapshot if one exists, or
builds a fresh one on first call. The background interval refreshes it every
`dashboardUpdateIntervalMs`.

## Topology query

```ts
const result = await obs.queryTopology({
  includeMetrics: true,
});
// {
//   topology: ResourceClusterTopology,
//   filteredNodes: NodeResourceCapacity[],
//   filteredResources: ResourceMetadata[],
//   aggregatedMetrics: { totalResources, healthyResources, performance, healthScore },
// }
```

## Scaling analysis

```ts
const analysis = await obs.getScalingAnalysis('6hours');  // '1hour' | '6hours' | '24hours'
// {
//   currentState: { totalNodes, totalCapacity, currentUtilization, bottlenecks },
//   projectedDemand: { timeHorizon, expectedLoad, expectedResources, expectedConnections },
//   recommendations: {
//     scaleUp: true,
//     scaleDown: false,
//     addNodes: 2,
//     removeNodes: [],
//     redistributeResources: [],
//     urgency: 'medium',   // 'low' | 'medium' | 'high' | 'critical'
//   },
//   costAnalysis: { currentCost, projectedCost, savings, efficiency },
// }
```

## Geographic analysis

```ts
const geo = await obs.getGeographicAnalysis();
// {
//   regions: {
//     'us-east-1': { nodes: 3, resources: 200, ... },
//     'eu-west-1': { nodes: 2, resources: 112, ... },
//   },
//   crossRegionLatency: { 'us-east-1→eu-west-1': 72 },
//   dataResidency: { ... },
// }
```

## Performance trends

```ts
const perf = await obs.getPerformanceTrends();
// {
//   trends: {
//     connections:   { current: 4400, trend: 'up', rate: 23 },
//     messageVolume: { current: 1200, trend: 'stable', rate: 1 },
//     nodeHealth:    { current: 1.0,  trend: 'stable', rate: 0 },
//     latency:       { current: 14.2, trend: 'down', rate: -0.3 },
//   },
//   predictions: {
//     nextHour:    { connections: 4600, messageVolume: 1250 },
//     next6Hours:  { connections: 5100, messageVolume: 1350 },
//     next24Hours: { connections: 6200, messageVolume: 1600 },
//   },
//   alerts: [
//     { type: 'trend', severity: 'warning', message: '...', metric: 'connections', value: 4400 }
//   ],
// }
```

Predictions and alerts are derived from the internal historical topology
snapshot ring (up to `maxHistorySize` snapshots). Alerts are not automatically
emitted as events — call `getPerformanceTrends()` and inspect `alerts` in your
monitoring loop.

## Registering resources and capacity

```ts
// Register a resource type with capacity and placement constraints
await obs.registerResource('game-session', {
  defaultReplicationFactor: 2,
  capacityLimits: {
    maxInstancesPerNode: 100,
    maxConnectionsPerInstance: 50,
  },
  placementConstraints: {
    allowedZones: ['us-east-1a', 'us-east-1b'],
    affinityRules: ['game-server'],
    antiAffinityRules: ['batch-worker'],
  },
});

// Push live metrics for a specific resource
await obs.updateResourceMetrics('session:42', {
  connectionCount: 12,
  messageRate: 30,
  lastActivity: Date.now(),
});

// Declare this node's resource capacity
import type { NodeResourceCapacity } from 'distributed-core';

await obs.registerNodeCapacity({
  nodeId: cluster.localNodeId,
  region: 'us-east-1',
  zone: 'us-east-1a',
  capacity: { maxResources: 500, maxConnections: 10_000, cpu: 8, memory: 16384 },
  utilization: { resources: 0, totalConnections: 0, cpu: 0, memory: 0 },
  health: { status: 'healthy', score: 1.0, lastCheck: Date.now() },
});
```

## Events

```ts
// Topology changed (fired by ResourceTopologyManager)
obs.on('topology:updated', () => {
  obs.getDashboard().then((dash) => pushToMonitoringSystem(dash));
});

// Lifecycle
obs.on('lifecycle:started', () => { });
obs.on('lifecycle:stopped', () => { });

// Metric push acknowledged
obs.on('resource-metrics-updated', ({ resourceId, metrics }) => { });

// Capacity registration acknowledged
obs.on('node-capacity-registered', (capacity) => { });
```

## Operational notes

- **Dashboard is cached.** `getDashboard()` returns the last snapshot within
  the update window. For fresh data, call `queryTopology()` directly (always
  reads from `ResourceTopologyManager` live).
- **Scaling analysis is heuristic.** `getScalingAnalysis()` derives projections
  from the historical snapshot ring using linear extrapolation. Treat
  recommendations as guidance, not hard directives. Wire your auto-scaler with
  additional safeguards (cooldown periods, min/max bounds).
- **`getResourcePlacementRecommendations()` returns empty in the current
  implementation.** The method signature is part of the public API but the
  placement optimizer is not yet implemented. Do not rely on it for production
  decisions.
- **Topology snapshots accumulate in memory.** The ring is capped at
  `maxHistorySize` (default 100). At 10-second intervals this provides ~17
  minutes of trend data. Raise `maxHistorySize` for longer trend windows at
  the cost of memory.
