# room-ownership — `RebalanceManager` worked example

A 3-node, single-process demo of room-style exclusive ownership using the
primitives `websocket-gateway` integrates against in Track 4.

## What it shows

- `createCluster` boots three in-memory nodes that converge into a single membership view.
- Each node wires:
  - `CrdtEntityRegistry` — recommended for partition tolerance (LWW + tombstones).
  - `ResourceRouter` with `HashPlacement` — every node agrees deterministically on each room's owner.
  - `EntityRegistrySyncAdapter` — propagates registry mutations across the cluster's PubSub.
  - `RebalanceManager` — the single integration surface. Subscribes directly to the router's `resource:claimed` / `resource:transferred` and emits `ownership:gained` / `ownership:lost` on real ownership transitions.
- 6 rooms claimed via `HashPlacement` produce a deterministic initial map.
- An explicit `router.transfer()` from node-A → node-C demonstrates the **ownership-transition contract**: `ownership:lost` fires on the source, `ownership:gained` fires on the destination, both within one PubSub round-trip.

The demo exits 0 in ~6 seconds (mostly startup + the 5s graceful-stop drain at teardown).

## Run

```bash
# from the repo root
npx tsx examples/room-ownership/run.ts
```

You should see, in order:

1. `Cluster converged: true` with `member-count=3` per node.
2. Six `ownership:gained` lines as each node claims its hash-assigned rooms.
3. The initial ownership map.
4. One `ownership:lost` (on node-A) and one `ownership:gained` (on node-C) for `room-epsilon`.
5. The final ownership map confirming `room-epsilon` is now node-C's.
6. `PASS: room-epsilon migrated A → C; ownership events fired on both sides`.

## What it does NOT show

The **AutoReclaimPolicy + node-failure recovery path**. As of `v0.3.0` the
end-to-end story for "node dies → orphans get reclaimed → `ownership:gained`
fires on the new owner" is **not validated** under the in-memory transport.
Specifically, graceful stop doesn't propagate membership changes fast enough
for `AutoReclaimPolicy`'s `HashPlacement` query to see the dead node as
removed; the policy still picks the dead node and skips with `reclaim:skipped strategy-chose-other`.

**Status:** Fixed in `v0.3.2` (option 2). `ResourceRouter` now listens for `member:updated` from `ClusterManager`; ALIVE → non-ALIVE transitions fire `_handleNodeLeft` immediately, closing the LEAVING-window gap. The ownership-vacuum window collapses from ~5-6 s to ~one gossip interval. Verified by `test/integration/auto-reclaim-graceful-stop.test.ts`.

This demo intentionally still demonstrates the explicit-transfer path because it's the cleanest illustration of the `RebalanceManager` event contract. To exercise the failure-recovery path on your stack, kill a node and watch the surviving routers emit `ownership:gained` for each reclaimed resource.

## Wiring template (for Track 4 integration)

This is the import + per-node setup websocket-gateway should mirror:

```ts
import {
  EntityRegistryFactory,
  EntityRegistrySyncAdapter,
  ResourceRouter,
  HashPlacement,
  RebalanceManager,
  OwnershipChangePayload,
} from 'distributed-core';

// Per node:
const registry = EntityRegistryFactory.create({ type: 'crdt', nodeId });
const router = new ResourceRouter(nodeId, registry, cluster, { placement: new HashPlacement() });
const syncAdapter = new EntityRegistrySyncAdapter(registry, pubsub, nodeId, { topic: 'rooms' });
const manager = new RebalanceManager(router, cluster);

await registry.start();
await router.start();
await syncAdapter.start();
await manager.start();

manager.on('ownership:gained', (p: OwnershipChangePayload) => {
  // Hydrate presence state for room p.resourceId
});
manager.on('ownership:lost', (p: OwnershipChangePayload) => {
  // Flush presence state for room p.resourceId
});
```

## Files

- `run.ts` — the demo, ~330 lines including phase headers and verification asserts.
- `package.json` — local npm shell so the example resolves `distributed-core` as a real package import.
