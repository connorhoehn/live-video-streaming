# Range Coordinator

Use `RangeCoordinator` when you need to partition work into named ranges (shards)
and distribute ownership of those ranges across a ring of nodes. Each node
implements a `RangeHandler` and the coordinator automatically acquires ranges on
join, releases them on leave, and rebalances after membership changes.

For the full cluster stack (PubSub, ResourceRouter, DistributedLock, metrics)
see `docs/patterns/cluster-setup.md`. `RangeCoordinator` is the lower-level
shard-only primitive — use it when you need range routing without the full
`Cluster` facade.

## When to use

| Scenario | Guidance |
|---|---|
| Partition work by hash range (rooms, sessions, queues) | One ring per service type; range = shard |
| Single-process test / dev | `coordinator: 'in-memory'`, `transport: 'in-memory'` |
| Multi-node gossip-based coordination | `coordinator: 'gossip'`, `transport: 'ws'` |
| Route a message to the node owning range X | `sendMessage({ targetRangeId: X, ... })` |
| Inspect current ownership | `getOwnedRanges()` / `getClusterStatus()` |

## Implementing RangeHandler

`RangeHandler` is the application contract — implement it to react to range
ownership changes and incoming messages:

```ts
import type { RangeHandler, RangeId, ClusterInfo, ClusterMessage } from 'distributed-core';

class RoomHandler implements RangeHandler {
  private readonly rooms = new Map<string, RoomState>();

  async onJoin(rangeId: RangeId, clusterInfo: ClusterInfo): Promise<void> {
    // This node now owns rangeId — activate/load state
    console.log(`acquired range ${rangeId}; cluster has ${clusterInfo.members.length} nodes`);
    await this.loadRoomState(rangeId);
  }

  async onMessage(message: ClusterMessage): Promise<void> {
    // Route incoming message to the owned range's handler
    await this.rooms.get(message.targetRangeId!)?.handle(message.payload);
  }

  async onLeave(rangeId: RangeId): Promise<void> {
    // This node is releasing rangeId — flush/persist state
    await this.flushRoomState(rangeId);
    this.rooms.delete(rangeId);
  }

  // Optional — called on topology changes (new node joined/left)
  async onTopologyChange?(clusterInfo: ClusterInfo): Promise<void> {
    console.log('topology changed, now have', clusterInfo.assignedRanges.length, 'ranges');
  }
}
```

## Construction and start

```ts
import { createClusterNode } from 'distributed-core';

const node = createClusterNode({
  ringId: 'rooms',                // service type — all nodes in the same ring share ranges
  rangeHandler: new RoomHandler(),
  coordinator: 'in-memory',       // 'in-memory' (tests) | 'gossip' (production)
  transport: 'in-memory',         // 'in-memory' | 'ws' | 'tcp' | 'udp'
  seedNodes: [],                  // peer addresses for gossip bootstrap
  nodeId: 'node-1',               // optional; auto-generated if omitted
  metadata: { zone: 'us-east-1a' },
  logging: { enableFrameworkLogs: false },
});

await node.start();
// → coordinator initialized → cluster joined → ranges assigned → onJoin called per range
```

For multi-node gossip wiring, add peer addresses to `seedNodes`:

```ts
createClusterNode({
  ringId: 'rooms',
  coordinator: 'gossip',
  transport: 'ws',
  seedNodes: ['ws://node-2:9000', 'ws://node-3:9000'],
  // ...
});
```

## Sending messages to a range

```ts
await node.sendMessage({
  id: crypto.randomUUID(),
  type: 'room:join',
  payload: { userId, roomId },
  sourceNodeId: node.nodeId,
  targetRangeId: roomId,          // coordinator routes to the owning node
  timestamp: Date.now(),
});
```

If this node owns `targetRangeId`, the message is delivered locally via
`onMessage`. Otherwise it is queued for routing to the remote owner.

## Inspecting state

```ts
// Ranges owned by this node
const owned = await node.getOwnedRanges();
// → ['range-0', 'range-3', 'range-7']

// Full cluster view
const view = await node.getClusterStatus();
// → { nodes: Map<nodeId, NodeStatus>, leases: Map<rangeId, RangeLease>, ... }

// Trigger an explicit rebalance pass
await node.rebalanceRanges();
```

## Lifecycle

```ts
process.on('SIGTERM', async () => {
  await node.stop();
  // → releases all owned ranges → onLeave called per range → coordinator stopped
  process.exit(0);
});
```

`stop()` releases all owned ranges synchronously before shutting down the
coordinator, so `onLeave` is called for each range before the process exits.

## Operational notes

- **`ringId` defines the shard pool.** All nodes with the same `ringId` compete
  for the same set of ranges. Use distinct `ringId` values for different service
  types (e.g. `'rooms'` vs `'sessions'`).
- **Rebalance cadence.** The coordinator rebalances 30s after start and then
  every 30s (1s in test mode). Call `rebalanceRanges()` explicitly after
  significant topology changes if faster convergence is needed.
- **In-memory coordinator is single-process.** Use `coordinator: 'in-memory'`
  for tests and `coordinator: 'gossip'` for production multi-node deployments.
- **Message queue.** Messages sent to ranges this node doesn't own are queued
  in memory until the routing layer resolves the owner. In production, wire a
  real transport so messages reach the owning node.
