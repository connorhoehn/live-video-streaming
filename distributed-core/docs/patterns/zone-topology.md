# Zone Topology

Use `ZoneTopology` as the single source of truth for zone-aware decisions in
multi-AZ deployments. It bridges static `TopologyConfig` (which zones exist,
which zone this node is in) with live cluster membership (which zones are
currently healthy). Downstream code — placement strategies, quorum policies,
replication batching — queries `ZoneTopology` rather than reading zone fields
from membership records directly.

Single-AZ deployments still construct it; all methods return sensible defaults
(`getLocalZone() === 'default'`, `isMultiAz() === false`).

## When to use

| Scenario | Guidance |
|---|---|
| Zone-aware placement: skip down zones | `getHealthyZones()` → filter candidate replicas |
| Zone-quorum: require writes to N zones | `getMinZonesForQuorum()` for the minimum threshold |
| Routing: which zone is this node in? | `getZoneFor(nodeId)` from membership events |
| Alert on zone degradation | Listen for `zone-state-changed` events |
| Single-AZ: no code changes needed | Construct with `mode: 'single-az'`; APIs behave consistently |

## TopologyConfig

Configured once in `BootstrapConfig.topology` and immutable for the node's
lifetime:

```ts
const topology: TopologyConfig = {
  mode: 'multi-az',
  localZone: 'us-east-1a',           // this node's zone
  expectedZones: ['us-east-1a', 'us-east-1b', 'us-east-1c'],
  minZonesForQuorum: 2,               // optional; defaults to floor(n/2)+1
};
```

For single-AZ deployments omit `topology` or pass `mode: 'single-az'` — all
zone queries fall back to the `'default'` zone.

## Construction

`ZoneTopology` subscribes to `membership:updated` on the `ClusterManager` to
derive live zone state. Construct it after the cluster manager is ready:

```ts
import { ZoneTopology } from 'distributed-core';

const zoneTopology = new ZoneTopology(
  localNodeId,
  clusterManager.config.topology,  // TopologyConfig | undefined
  clusterManager,
);

// On shutdown — detach membership listener
zoneTopology.dispose();
```

## Zone state queries

```ts
// Which zone is this node in?
const myZone = zoneTopology.getLocalZone();   // 'us-east-1a'

// All configured zones (static — from TopologyConfig.expectedZones)
const zones = zoneTopology.getAllZones();     // ['us-east-1a', 'us-east-1b', 'us-east-1c']

// Is the cluster in multi-AZ mode?
const isMultiAz = zoneTopology.isMultiAz();  // true

// Which zone is a peer node in?
const zone = zoneTopology.getZoneFor('node-7');  // 'us-east-1b' | null

// All nodes in a zone (all statuses)
const peers = zoneTopology.getNodesInZone('us-east-1b');

// Current health of a zone
const state = zoneTopology.getZoneState('us-east-1b');
// → 'healthy' | 'degraded' | 'down'

// Only currently-healthy zones
const healthy = zoneTopology.getHealthyZones();
// → ['us-east-1a', 'us-east-1c']  (us-east-1b may be down)
```

## Zone state semantics

| State | Meaning |
|---|---|
| `healthy` | At least one `ALIVE` node in the zone |
| `degraded` | Only `SUSPECT` nodes — no `ALIVE` node reached yet |
| `down` | All nodes are `DEAD` / `LEAVING` / `DRAINING`, or zone is empty |

The local node is always treated as `ALIVE` in its own zone, even before its
gossip record propagates to the membership table during early startup.

## Reacting to zone failures

```ts
zoneTopology.on('zone-state-changed', ({ zone, from, to }) => {
  logger.warn('zone state transition', { zone, from, to });

  if (to === 'down') {
    metrics.increment('zone.down', { zone });
    placementStrategy.excludeZone(zone);
  } else if (to === 'healthy' && from !== 'healthy') {
    placementStrategy.includeZone(zone);
  }
});
```

The event fires only on transitions (not on every membership tick) and only
after the initial seed — the first batch of zone states is seeded silently at
construction time.

## Zone-aware placement example

```ts
function pickReplicaZones(replicationFactor: number): string[] {
  const healthy = zoneTopology.getHealthyZones();
  // Prefer spreading across zones; fall back to local zone if others are down
  if (healthy.length === 0) return [zoneTopology.getLocalZone()];
  return healthy.slice(0, replicationFactor);
}

function pickReplicaNodes(zones: string[]): string[] {
  return zones.flatMap(z => zoneTopology.getNodesInZone(z))
    .filter(id => clusterManager.membership.getMember(id)?.status === 'ALIVE');
}
```

## Operational notes

- **Static vs live zone sets.** `getAllZones()` returns the *configured* set
  (from `expectedZones`). `getNodesInZone(z)` queries live membership. A zone
  can be in `getAllZones()` but return `getZoneState() === 'down'` when all
  its nodes have failed.
- **`getMinZonesForQuorum()`** is exposed for downstream quorum policies (P3)
  and is not consulted internally by `ZoneTopology` itself. Use it to set
  quorum thresholds in Raft or write-concern logic.
- **`dispose()` in tests.** Detaches the `membership:updated` listener.
  Always call it after test runs to avoid EventEmitter listener leaks across
  test cases.
