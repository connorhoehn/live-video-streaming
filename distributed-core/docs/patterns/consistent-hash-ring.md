# Consistent Hash Ring

Use `ConsistentHashRing` to map arbitrary keys to cluster nodes via a
virtual-node consistent hash ring. Adding or removing a node displaces only
`1/n` of the keys — far better than modulo hashing.

`ZoneSpreadPlacement` composes on top of `ConsistentHashRing` to pick replicas
that are guaranteed to span distinct availability zones when possible.

## When to use

| Scenario | Guidance |
|---|---|
| Route a key to its primary owner | `ring.getNode(key)` — one node, lowest churn |
| Fan out to N replicas without zone awareness | `ring.getNodes(key, n)` |
| N replicas, one per AZ | `ZoneSpreadPlacement.resolve(key, n)` |
| Rebuild ring after membership change | `ring.rebuild(members)` — ALIVE nodes only |
| Inspect ring distribution | `ring.getStats()` |

## ConsistentHashRing

### Construction

```ts
import { ConsistentHashRing } from 'distributed-core';

// 100 virtual nodes per physical node (default) — higher = better distribution
const ring = new ConsistentHashRing(150);
```

More virtual nodes per physical node gives more uniform load distribution at
the cost of more ring entries. 100–200 covers most deployments.

### Membership management

```ts
// Add nodes individually
ring.addNode('node-1');
ring.addNode('node-2');
ring.addNode('node-3');

// Or rebuild from cluster membership (replaces entire ring)
ring.rebuild(members);  // MembershipEntry[] — only ALIVE nodes are added

// Remove a node on departure
ring.removeNode('node-2');
```

`rebuild` is the preferred path after a membership event — it clears the ring
and re-adds all ALIVE members in one pass.

### Key lookup

```ts
// Primary owner — returns null only when the ring is empty
const owner: string | null = ring.getNode(sessionId);

// Replication targets — unique nodes in ring-walk order
const replicas: string[] = ring.getNodes(sessionId, 3);
// → ['node-1', 'node-3', 'node-5']  (deterministic for same key + membership)
```

`getNodes` returns up to `count` unique physical nodes regardless of virtual
node count. If fewer than `count` nodes are in the ring, returns all of them.

### Diagnostics

```ts
const stats = ring.getStats();
// → { totalVirtualNodes: 450, uniqueNodes: 3, averageVirtualNodes: 150 }

// Drop the SHA-256 per-key cache (safe to call anytime; cache is a hot-path
// optimization only, not correctness-critical)
ring.clearHashCache();
```

## ZoneSpreadPlacement

`ZoneSpreadPlacement` wraps `ConsistentHashRing` + `ZoneTopology` to enforce
one-replica-per-zone placement (up to `replicationFactor` replicas).

```ts
import { ZoneSpreadPlacement } from 'distributed-core';

const spread = new ZoneSpreadPlacement(ring, zoneTopology);
```

### Resolve replicas

```ts
const decision = spread.resolve('stream-abc', 3);
// decision.nodes  → ['node-a', 'node-c', 'node-e']  (one per zone)
// decision.zones  → ['us-east-1a', 'us-east-1b', 'us-east-1c']
// decision.degraded → false (all 3 zones covered)
```

`ZoneSpreadDecision` fields:

| Field | Type | Meaning |
|---|---|---|
| `nodes` | `string[]` | Replica node IDs in ring-walk order |
| `zones` | `string[]` | Zone for each node, same order |
| `degraded` | `boolean` | `true` when fewer distinct zones than requested replicas |

When `degraded === true`, some replica slots were filled with nodes from
already-covered zones. Alert and consider pausing writes until zone health
recovers.

```ts
if (decision.degraded) {
  metrics.increment('placement.degraded', { key: 'stream-abc' });
}
```

### Shortcut for node IDs only

```ts
const nodes: string[] = spread.getNodes('stream-abc', 3);
// Equivalent to spread.resolve(...).nodes
```

## Combined wiring example

```ts
import { ConsistentHashRing, ZoneSpreadPlacement, ZoneTopology } from 'distributed-core';

// Build ring from current alive members
const ring = new ConsistentHashRing(150);
ring.rebuild(clusterManager.membership.getAliveMembers());

// Wire zone topology from the cluster
const zoneTopology = new ZoneTopology(localNodeId, topologyConfig, clusterManager);
const spread = new ZoneSpreadPlacement(ring, zoneTopology);

// On membership change, rebuild ring
clusterManager.on('member-joined', () => ring.rebuild(clusterManager.membership.getAliveMembers()));
clusterManager.on('member-left',   () => ring.rebuild(clusterManager.membership.getAliveMembers()));

// Place replicas
function pickReplicas(resourceId: string, replicationFactor: number): string[] {
  const { nodes, degraded } = spread.resolve(resourceId, replicationFactor);
  if (degraded) logger.warn('degraded placement', { resourceId });
  return nodes;
}
```

## Operational notes

- **SHA-256 breaking change.** In a previous version the ring used MD5
  hashing. The current version uses SHA-256 (FIPS-compliant). Upgrading the
  library across a rolling deployment reshuffles key-to-node assignments for
  the mixed-version window. Plan for a brief ownership transfer storm, or
  upgrade all nodes simultaneously.
- **Hash cache is per-ring instance.** The ring caches SHA-256 results per key
  for repeated hot-path lookups. Call `clearHashCache()` if you suspect stale
  entries, but this should not be necessary under normal operation.
- **`rebuild` versus incremental `addNode`/`removeNode`.** Both are correct.
  `rebuild` is simpler on bulk changes; incremental calls are fine for one node
  at a time. Both re-sort the ring after each structural change.
- **`ZoneSpreadPlacement` falls back gracefully.** In a single-AZ deployment
  (one zone, many nodes), it degrades to `ring.getNodes` behaviour with
  `degraded: true` on every multi-replica request. All replica slots are still
  filled.
- **Determinism is per-version.** Given the same key, same membership, and
  same library version, `getNode`/`getNodes`/`resolve` always return the same
  answer. Cross-version determinism is not guaranteed due to hash algorithm
  changes.
