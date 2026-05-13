# Peer Messaging

`PeerMessaging` is the peer-addressed delivery layer. It wraps a `Transport`
and `ClusterManager` to provide topic-based fire-and-forget sends and
request/response calls between named cluster nodes.

## When to use

| Scenario | Tool |
|---|---|
| Send a notification to a specific node | `sendToPeer` |
| Request data from a specific node and await a reply | `requestPeer` |
| Route cross-node calls in resource routing | Pair with `ForwardingRouter` |
| Durable delivery to temporarily-offline peers | Wire `HintedHandoffQueue` |

`PeerMessaging` is available on the cluster facade:

```ts
const messaging = cluster.peerMessaging;  // PeerMessaging — already started
```

Or construct directly when you need custom config:

```ts
import { PeerMessaging } from 'distributed-core';
import type { PeerMessagingConfig } from 'distributed-core';

const messaging = new PeerMessaging(
  transport,
  clusterManager,
  'node-1',
  {
    maxQueueSize: 1000,            // per-peer outbound queue cap (default)
    defaultTimeoutMs: 5_000,       // default send/request timeout (default)
    defaultOverflow: 'fail-fast',  // backpressure mode: fail-fast | drop-oldest
    dedupTtlMs: 60_000,            // at-least-once dedup window (default 60 s)
    defaultDeliverySemantics: 'at-most-once',
    hintedHandoff,                 // optional HintedHandoffQueue for durable delivery
  },
);
messaging.start();
```

---

## Fire-and-forget sends

```ts
// Send to a specific peer on a named topic
await messaging.sendToPeer('node-2', 'room.state-sync', { roomId: 'room-42' });

// At-least-once delivery — auto-retries on transport error (up to 3 times)
await messaging.sendToPeer('node-3', 'session.evict', { sessionId: 's1' }, {
  deliverySemantics: 'at-least-once',
  retries: 3,
  timeoutMs: 10_000,
});

// FIFO per (peer, topic) — serializes sends; only one in-flight at a time
await messaging.sendToPeer('node-2', 'ordered.event', payload, { fifo: true });
```

**Errors thrown by `sendToPeer`:**

| Error | Condition |
|---|---|
| `PeerNotFoundError` | Peer not in membership table |
| `PeerNotAliveError` | Peer is not ALIVE (pass `allowLeaving: true` for LEAVING peers) |
| `PeerBackpressureError` | Queue full and overflow mode is `'fail-fast'` |
| `PeerSendTimeoutError` | Transport did not confirm delivery within `timeoutMs` |

---

## Request/response

```ts
// Request data from a peer — resolves with the peer's handler return value
const result = await messaging.requestPeer<MyRequest, MyResponse>(
  'node-2',
  'room.get-state',
  { roomId: 'room-42' },
  { timeoutMs: 3_000 },
);
```

The timeout covers the full round-trip including remote handler execution.
`PeerRequestTimeoutError` is thrown when the deadline passes without a reply.

---

## Receiving messages and requests

```ts
// Fire-and-forget receiver — errors are caught and emitted as 'peer-handler-error'
const unsub = messaging.onPeerMessage<RoomSyncPayload>(
  'room.state-sync',
  async ({ from, topic, payload }) => {
    await applySync(payload);
  },
);
// Call unsub() to unregister

// Request handler — must return a value; thrown errors are sent back as error envelopes
const unsubReq = messaging.onPeerRequest<GetStateRequest, GetStateResponse>(
  'room.get-state',
  async ({ from, payload }) => {
    const state = roomMap.get(payload.roomId);
    if (!state) throw new Error(`room ${payload.roomId} not found`);
    return { state };
  },
);
```

Handlers registered with `onPeerMessage` are fire-and-forget on the send
side. Errors thrown from the handler are caught, not propagated to the sender.

---

## Hinted handoff — durable delivery to temporarily offline peers

When a `HintedHandoffQueue` is wired, a `sendToPeer` failure to a
membership-known-but-not-ALIVE peer stores the message as a hint instead of
throwing. When the peer recovers, drain the queue:

```ts
// Wired at construction via config.hintedHandoff
// In your cluster's 'node-recovered' handler:
cluster.on('node-recovered', async ({ nodeId }) => {
  await messaging.drainHintsFor(nodeId);
});
```

---

## Lifecycle

```ts
messaging.start(); // registers transport.onMessage; idempotent
messaging.stop();  // detaches handlers; rejects all pending requests
messaging.isStarted(); // boolean
```

---

## Delivery semantics summary

| Mode | Behavior |
|---|---|
| `at-most-once` (default) | Single attempt; drops on error |
| `at-least-once` | Retries up to `retries` times; deduplication via `dedupTtlMs` window |

With `at-least-once` the receiver-side dedup cache prevents a message from
being delivered more than once within `dedupTtlMs`. This requires the sender
to keep the same envelope ID across retries — `PeerMessaging` handles this
automatically.

---

## Operational notes

- **Cluster facade wires `PeerMessaging` automatically.** The `cluster.peerMessaging`
  accessor returns a ready-to-use instance; no manual construction needed.
- **`maxQueueSize` is per-peer.** Each distinct `peerId` gets its own bounded
  queue. A slow or unresponsive peer cannot block sends to other peers.
- **`requestPeer` is correlation-ID matched.** Responses are matched to the
  originating request by ID. Spurious responses or late replies arriving after
  timeout are silently discarded.
- **FIFO serializes per (peer, topic).** With `fifo: true`, the next send to
  the same (peer, topic) waits for the previous one to complete. Use it for
  ordered event streams where delivery order matters.
- **`stop()` rejects all pending `requestPeer` calls** with
  `PeerDisconnectedError`. Wire `stop()` during cluster shutdown after
  draining in-flight work.

## See also

- `src/messaging/peer/PeerMessaging.ts` — full implementation
- `src/messaging/peer/types.ts` — envelope shape, SendOptions, RequestOptions
- `docs/patterns/hinted-handoff.md` — durable delivery to offline peers
- `docs/patterns/resource-routing.md` — ForwardingRouter uses PeerMessaging
