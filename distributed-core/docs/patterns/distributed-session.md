# Pattern: DistributedSession

**Primitives:** `DistributedSession<S, U>`, `SharedStateAdapter<S, U>`,
`SessionInfo<S>`

**When to use:** You have per-user or per-room state that needs to
live on exactly one node (the owner), survive node failures by being
re-created on another node, and be evicted when idle. Classic use
cases: WebSocket user sessions, collaborative editing rooms, live
video broadcast contexts.

`DistributedSession` wraps `ResourceRouter` to:
- Route `join()` calls to the correct node (or claim ownership here).
- Evict sessions automatically after `idleTimeoutMs` of no `apply()`.
- Surface `session:orphaned` when the owner dies so the app can
  migrate or discard the session.

---

## Implementing SharedStateAdapter

Your concrete state type `S` and update type `U` are the only
app-specific pieces. Provide them via a `SharedStateAdapter`:

```typescript
import type { SharedStateAdapter } from 'distributed-core';

interface ChatRoomState {
  participants: Set<string>;
  lastMessage: string;
}
type ChatRoomUpdate =
  | { kind: 'join'; userId: string }
  | { kind: 'leave'; userId: string }
  | { kind: 'message'; text: string };

const adapter: SharedStateAdapter<ChatRoomState, ChatRoomUpdate> = {
  createState: () => ({ participants: new Set(), lastMessage: '' }),

  applyUpdate(state, update) {
    switch (update.kind) {
      case 'join':
        state.participants.add(update.userId);
        return state;
      case 'leave':
        state.participants.delete(update.userId);
        return state;
      case 'message':
        return { ...state, lastMessage: update.text };
    }
  },

  serialize: (state) => JSON.stringify({
    participants: [...state.participants],
    lastMessage: state.lastMessage,
  }),
  deserialize: (raw) => {
    const obj = JSON.parse(raw as string);
    return { participants: new Set(obj.participants), lastMessage: obj.lastMessage };
  },
};
```

`applyUpdate` may mutate `state` in place (Sets, Maps, etc.) and return it,
or return a new object — both work. `serialize`/`deserialize` are called by
snapshot/restore paths; they are not used during normal `join()`/`apply()`.

---

## Wiring

```typescript
import { DistributedSession, ResourceRouter, HashPlacement } from 'distributed-core';

const router = new ResourceRouter(nodeId, registry, cluster, {
  placement: new HashPlacement(),
  metrics,
});

const sessions = new DistributedSession<ChatRoomState, ChatRoomUpdate>(
  nodeId,
  router,
  adapter,
  {
    idleTimeoutMs: 10 * 60 * 1000,  // 10 min idle → evict (default: 5 min)
    placement: new HashPlacement(), // how to pick owner on join (default: local)
    ownsRouter: true,               // true = start/stop router with sessions
    metrics,
  },
);

await sessions.start();
```

---

## Session lifecycle

### Join — claim or route

```typescript
const info: SessionInfo<ChatRoomState> = await sessions.join('room:abc');

if (info.isLocal) {
  // This node is the owner; state is live here
  console.log(info.state.participants);
} else {
  // Another node owns it — forward the connection there
  await forwardToNode(info.ownerNodeId, request);
}
```

`join()` is idempotent: calling it again for an already-owned session
returns the existing state without a double-claim.

### Apply — update state

```typescript
// Must be called on the owning node (isLocal === true)
const newState = await sessions.apply('room:abc', {
  kind: 'join',
  userId: 'user-99',
});
// Resets the idle timer — session lives on as long as apply() is called

// Sessions not on this node throw SessionNotLocalError
// Catch and forward to the owning node instead
```

### Read state without updating

```typescript
const state = sessions.getState('room:abc');
// null if session is not local or doesn't exist
```

### Leave — release ownership

```typescript
await sessions.leave('room:abc');
// Cancels idle timer; removes local state; releases router claim
// Other nodes may reclaim via AutoReclaimPolicy
```

---

## Events

```typescript
sessions.on('session:created', (sessionId, initialState) => {
  // This node just became owner of a new session
  logger.info({ sessionId }, 'session created');
});

sessions.on('session:evicted', (sessionId) => {
  // Idle timeout expired — session was released
  metrics.increment('session.evictions');
});

sessions.on('session:orphaned', (sessionId) => {
  // The original owner died; this node's router observed the orphan.
  // If AutoReclaimPolicy is running, it will claim the session.
  // The app may want to notify the client to re-join.
  pubsub.publish(`session.orphaned.${sessionId}`, {});
});
```

---

## Active session count

```typescript
const count = sessions.size;  // number of sessions owned locally
```

With `metrics` wired, the session registry emits:
- `session.active.gauge` — current local owner count
- `session.created.count` — total sessions created
- `session.evicted.count` — total idle evictions
- `session.orphaned.count` — total orphaned events received
- `session.apply.latency_ms` — histogram of apply() processing time

---

## Pairing with AutoReclaimPolicy

When a node dies, its sessions become orphaned. `AutoReclaimPolicy`
re-claims them automatically. Wire `onReclaim` to rebuild any local
state that `DistributedSession` evicted when the claim was lost:

```typescript
import { AutoReclaimPolicy } from 'distributed-core';

const reclaim = new AutoReclaimPolicy(router, {
  onReclaim: async (sessionId, handle) => {
    // Re-join to initialize state for the reclaimed session
    await sessions.join(sessionId);
  },
  jitterMs: 300,
  metrics,
});
await reclaim.start();
```

---

## Shutdown

```typescript
await sessions.stop();
// Releases all locally owned sessions, cancels eviction timers.
// If ownsRouter=true, also stops the router.
```

`stop()` is idempotent.

---

## See also

- `src/cluster/sessions/DistributedSession.ts` — full API
- `src/gateway/state/types.ts` — SharedStateAdapter, SharedStateManagerConfig
- `docs/patterns/resource-routing.md` — ResourceRouter and AutoReclaimPolicy
- `docs/patterns/failure-detection.md` — node-failed event that triggers orphaning
- `docs/patterns/cluster-setup.md` — passing router to Cluster
