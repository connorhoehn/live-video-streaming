# Placement Strategy

`PlacementStrategy` controls which cluster node claims ownership of a new
resource. `ResourceRouter` calls `selectNode(resourceId, localNodeId,
candidates)` at placement time. Choose the strategy that matches your
affinity and load-distribution requirements.

## Choosing a strategy

| Strategy | Affinity | Distribution | Best for |
|---|---|---|---|
| `LocalPlacement` | Always local | None | Per-node resources (WebSocket clients, local queues) |
| `HashPlacement` | Stable by key | Even (consistent hash) | Stateless routing, session/room affinity |
| `LeastLoadedPlacement` | Dynamic | Balanced by count | Work queues, pipelines, recording jobs |
| `RandomPlacement` | None | Uniform | Stateless, no affinity needed |

## LocalPlacement

Assigns every resource to the calling node. Use when each node manages its
own resource population independently — no cross-node ownership transfers.

```ts
import { LocalPlacement } from 'distributed-core';

const router = new ResourceRouter(clusterManager, resourceRegistry, {
  placement: new LocalPlacement(),
});
```

**When to use:** WebSocket session handling where each gateway node owns the
sessions it accepted; per-node metrics collectors; edge-only caches.

## HashPlacement

Deterministic consistent-hash assignment. The same `resourceId` always maps
to the same node as long as cluster membership is stable. Built on
`ConsistentHashRing` — ring is rebuilt from `candidates` on each call.

```ts
import { HashPlacement } from 'distributed-core';

const router = new ResourceRouter(clusterManager, resourceRegistry, {
  placement: new HashPlacement(150),  // optional: virtual nodes per physical node (default 100)
});
```

**When to use:** Room or session routing where any node can receive a request
and forward it to the owning node. Provides stable affinity under steady
membership; when membership changes, a fraction of keys reassign (same as
consistent hashing).

**Trade-off:** Ring is rebuilt on every `selectNode` call. This is O(candidates)
and acceptable for cluster sizes < 1000. For hot placement paths, pass a
shared pre-built `ConsistentHashRing` to a custom strategy instead.

## LeastLoadedPlacement

Assigns to the candidate with the fewest current resource handles. Pass a
getter that returns all `ResourceHandle` objects at call time.

```ts
import { LeastLoadedPlacement } from 'distributed-core';

const router = new ResourceRouter(clusterManager, resourceRegistry, {
  placement: new LeastLoadedPlacement(() => resourceRegistry.getAllHandles()),
});
```

**When to use:** Pipeline execution, recording jobs, or compute tasks where
each resource has roughly equal cost and even distribution matters more than
key-stable affinity.

**Tie-breaking:** When multiple nodes share the minimum count, the local node
is preferred to avoid an unnecessary cross-node hop.

**Note:** `getAll()` is called synchronously on every `selectNode`. Keep it
O(total resources) and avoid expensive lookups here.

## RandomPlacement

Picks a uniformly random candidate on each call. No affinity — the same
key may land on different nodes across calls.

```ts
import { RandomPlacement } from 'distributed-core';

const router = new ResourceRouter(clusterManager, resourceRegistry, {
  placement: new RandomPlacement(),
});
```

**When to use:** Stateless scatter operations, fan-out tasks, or any case
where resource affinity is explicitly not required and even spread is the
only goal.

## Custom strategy

Implement the `PlacementStrategy` interface directly:

```ts
import type { PlacementStrategy, ResourceHandle } from 'distributed-core';

class ZoneLocalPlacement implements PlacementStrategy {
  constructor(private readonly localZone: string, private readonly topology: ZoneTopology) {}

  selectNode(_resourceId: string, localNodeId: string, candidates: string[]): string {
    // Prefer candidates in the local zone
    const zoneLocal = candidates.filter(
      id => this.topology.getZoneFor(id) === this.localZone
    );
    return zoneLocal[0] ?? localNodeId;
  }
}
```

`selectNode` must always return a non-null string. Return `localNodeId` as the
fallback when `candidates` is empty or no preferred candidate exists.

## Operational notes

- **`candidates` are ALIVE members.** `ResourceRouter` filters the membership
  table to alive nodes before passing them to `selectNode`. No strategy needs
  to re-filter for dead nodes.
- **`selectNode` is synchronous.** The interface is intentionally sync-only.
  If you need async data (e.g. a load query to an external store), cache the
  result outside and read it synchronously in `selectNode`.
- **`HashPlacement` breaks on library version upgrade.** If the ring's hash
  algorithm changes between library versions, key-to-node mappings reshuffle.
  See `docs/patterns/consistent-hash-ring.md` for details and migration
  guidance.
- **`LeastLoadedPlacement` under races.** Two concurrent placements may both
  read the same minimum-load count and pick the same node. This is intentional
  — the slight imbalance resolves on the next rebalance pass. For strict
  exclusive placement, use `DistributedLock` around the placement + claim.
