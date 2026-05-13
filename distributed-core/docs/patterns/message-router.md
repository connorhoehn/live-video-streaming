# Pattern — unified message routing (MessageRouter)

`MessageRouter` is the top-level routing hub for the gateway layer. It provides
a single API surface that orchestrates `PresenceManager`, `ChannelManager`, and
`PubSubManager` so callers never need to know which primitive owns which routing
path.

Wire `MessageRouter` once; call `sendToClient`, `sendToChannel`, `broadcast`,
or `publishToTopic` depending on the intended destination.

---

## Construction

```typescript
import {
  MessageRouter,
  PresenceManager,
  ChannelManager,
  PubSubManager,
  Transport,
} from 'distributed-core';

const router = new MessageRouter(
  localNodeId,   // this node's ID
  transport,     // Transport for cross-node delivery
  presence,      // PresenceManager — knows which node each client is on
  channels,      // ChannelManager — owns channel membership and broadcast
  pubsub,        // PubSubManager — topic fan-out
);
```

---

## Send to a specific client

```typescript
// Locates the client via PresenceManager; delivers locally or via transport
const delivered = await router.sendToClient('client-abc', { type: 'hello' });
if (!delivered) {
  // client not found in presence (not online anywhere in the cluster)
}
```

Listen for local deliveries on this node:

```typescript
router.on('local-delivery', ({ clientId, message }) => {
  const ws = wsConnections.get(clientId);
  ws?.send(JSON.stringify(message));
});
```

Listen for failed deliveries (client not in presence):

```typescript
router.on('delivery-failed', ({ target, reason }) => {
  logger.warn(`Failed to deliver to ${target}: ${reason}`);
});
```

---

## Send to a channel

```typescript
// Delegates to ChannelManager.broadcastToChannel
await router.sendToChannel('room:123', { type: 'chat', text: 'hi' });

// Exclude the sender from receiving the message
await router.sendToChannel('room:123', { type: 'chat', text: 'hi' }, senderClientId);
```

---

## Broadcast to all online clients

```typescript
// All clients across all nodes
await router.broadcast({ type: 'server-announcement', text: 'maintenance soon' });

// Filtered broadcast — only authenticated clients
await router.broadcast(
  { type: 'premium-event', data: '...' },
  (entry) => entry.tags?.auth === 'true'
);
```

Broadcast groups clients by their node and issues one transport message per
remote node to minimise network fan-out. Local clients receive a
`'local-broadcast'` event:

```typescript
router.on('local-broadcast', ({ clientIds, message }) => {
  for (const clientId of clientIds) {
    wsConnections.get(clientId)?.send(JSON.stringify(message));
  }
});
```

---

## Publish to a PubSub topic

```typescript
// Delegates to PubSubManager.publish; topic fan-out is handled cluster-wide
await router.publishToTopic('events:order-placed', { orderId: 'o-123' });
```

---

## Introspection

```typescript
const stats = router.getStats();
// {
//   messagesToClients: 1042,
//   messagesToChannels: 319,
//   broadcasts: 7,
//   topicPublishes: 88,
//   deliveryFailures: 3,
// }
```

---

## Routing decision table

| Destination | Method | Where resolved |
|---|---|---|
| Specific client | `sendToClient(clientId, msg)` | Presence lookup → local or transport |
| All members of a channel | `sendToChannel(channelId, msg)` | ChannelManager |
| All online clients (optionally filtered) | `broadcast(msg, filter?)` | Presence.getOnlineClients → group by node |
| Topic subscribers (async fan-out) | `publishToTopic(topic, payload)` | PubSubManager |

---

## Relationship to other gateway primitives

- `PresenceManager` — `MessageRouter` calls `getClientNode` and `getOnlineClients`; it does not manage presence entries directly.
- `ChannelManager` — `MessageRouter` delegates channel broadcast; it does not manage channel membership.
- `PubSubManager` — `MessageRouter` delegates topic publish; it does not manage subscriptions.

For details on each of those layers see their dedicated pattern pages:
[`presence-manager.md`](./presence-manager.md), [`channel-manager.md`](./channel-manager.md), [`pubsub-manager.md`](./pubsub-manager.md), [`peer-messaging.md`](./peer-messaging.md).

For a full WebSocket gateway assembly showing all four primitives wired together, see [`gateway-layer.md`](./gateway-layer.md).

---

## Source

`src/gateway/routing/MessageRouter.ts`
