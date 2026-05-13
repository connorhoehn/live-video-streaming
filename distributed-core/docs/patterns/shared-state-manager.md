# Pattern — cross-node shared state (SharedStateManager)

`SharedStateManager<S, U>` keeps a typed state object consistent across nodes
for a named channel. The node that owns a channel's `DistributedSession` applies
updates locally and fans them out via `PubSubManager`; follower nodes receive the
fan-out and maintain a shadow copy. Consumers get a uniform `subscribe` /
`applyUpdate` / `getSnapshot` surface regardless of which node holds the session.

Use it for real-time collaborative state that must survive client reconnections
and node failures: document collaboration, shared counters, live cursors, shared
game state.

---

## Core concepts

- **Owner node** — the node that holds the active `DistributedSession` for a
  channel. Only the owner applies updates; `SessionNotLocalError` is thrown on
  follower nodes if `applyUpdate` is called directly (route through the owner).
- **Follower nodes** — receive fan-out via PubSub and maintain a cached copy of
  the state for local read-path clients.
- **Adapter** — your code implements `SharedStateAdapter<S,U>` to define how state
  is created, updated, serialized, and deserialized. The manager is agnostic to
  the concrete state library (plain JSON, Yjs, Automerge, etc.).
- **Snapshot store** — optional `ISnapshotVersionStore<S>` for crash recovery. On
  subscribe the state is hydrated from the latest snapshot; on idle eviction or
  shutdown the current state is checkpointed.

---

## Implementing the adapter

```typescript
import type { SharedStateAdapter } from 'distributed-core';

interface CounterState { value: number }
type CounterUpdate = { delta: number };

const counterAdapter: SharedStateAdapter<CounterState, CounterUpdate> = {
  createState: () => ({ value: 0 }),
  applyUpdate: (state, update) => ({ value: state.value + update.delta }),
  serialize: (state) => JSON.stringify(state),
  deserialize: (raw) => JSON.parse(raw as string) as CounterState,
};
```

---

## Wiring the manager

```typescript
import {
  SharedStateManager,
  DistributedSession,
  PubSubManager,
} from 'distributed-core';

const session = new DistributedSession<CounterState, CounterUpdate>(
  nodeId, clusterManager, counterAdapter, { idleEvictionMs: 300_000 }
);

const mgr = new SharedStateManager(session, pubsub, counterAdapter, {
  snapshotDebounceMs: 5_000,   // checkpoint 5 s after last update
  snapshotStore,               // omit to skip persistence
});

await mgr.start();
```

---

## Subscribe and receive state

```typescript
// Client joins a channel — returns the current state snapshot
const state = await mgr.subscribe('clientId-xyz', 'channel:room-1');
console.log(state.value); // 0 on first subscribe, last committed on reconnect

// Listen for cross-node updates
mgr.on('state:updated', (channelId: string, newState: CounterState) => {
  pushToWebSocket(channelId, newState);
});
```

---

## Apply an update

```typescript
// Only works on the owner node; call through the routing layer from followers
await mgr.applyUpdate('channel:room-1', { delta: 1 });
// → fans out to all subscriber nodes via PubSub
```

---

## Unsubscribe

```typescript
await mgr.unsubscribe('clientId-xyz', 'channel:room-1');

// On client disconnect — unsubscribes all channels for that client
await mgr.onClientDisconnect('clientId-xyz');
```

---

## Snapshot hydration on reconnect

```typescript
// On subscribe, SharedStateManager auto-hydrates from snapshotStore if
// this is the first subscriber for a channel (prevCount === 0):
//   const persisted = await snapshotStore.getLatest(channelId);
//   if (persisted) session.hydrate(channelId, persisted.data);
//
// A debounced checkpoint is written after each applyUpdate.
// On shutdown, all active sessions are checkpointed.
```

---

## Introspection

```typescript
const stats = mgr.getStats();
// { activeSessions: 3, pendingCoalesce: 0, pendingEvictions: 1 }
```

---

## Ownership and routing

Updates must reach the owner node. A typical pattern at the gateway layer:

```typescript
// In your WebSocket message handler:
const ownerNodeId = cluster.getOwnerFor(channelId);
if (ownerNodeId === localNodeId) {
  await sharedState.applyUpdate(channelId, update);
} else {
  await transport.send({
    type: MessageType.CUSTOM,
    data: { action: 'apply-state', channelId, update },
  }, ownerNode);
}
```

---

## SharedStateManager vs. ChannelManager

| Concern | Primitive |
|---|---|
| Typed CRDT / document state, cross-node fan-out | `SharedStateManager<S,U>` |
| Opaque message broadcast to channel subscribers | `ChannelManager` |
| Low-latency HLC-timestamped updates | `HybridLogicalClock` + CRDT |

---

## Source

`src/gateway/state/SharedStateManager.ts`  
`src/gateway/state/types.ts`
