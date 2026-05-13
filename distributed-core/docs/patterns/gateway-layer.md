# Pattern — gateway layer assembly

The gateway layer routes messages between WebSocket clients and the cluster.
Four primitives compose the full stack:

| Primitive | Role |
|---|---|
| `ConnectionManager` | Local WebSocket lifecycle; tag-based broadcast to connections on this node |
| `PresenceManager` | Cluster-wide client presence; knows which node each client is on |
| `ChannelManager` | Channel membership and cross-node channel broadcast |
| `MessageRouter` | Unified routing hub — delegates to Presence, Channel, or PubSub based on destination |

Wire them once at startup; use `MessageRouter` for all outbound sends.

---

## Full wiring example

```typescript
import {
  Cluster,
  ConnectionManager,
  PresenceManager,
  ChannelManager,
  MessageRouter,
} from 'distributed-core';
import { WebSocketServer } from 'ws';

const cluster = await Cluster.create({ nodeId, pubsub: { type: 'memory' } });
await cluster.start();

// --- Gateway layer ---
const connections = new ConnectionManager({
  heartbeatInterval: 30_000,
  timeoutMs: 60_000,
});

const presence = new PresenceManager(
  nodeId,
  cluster.transport,
  cluster.clusterManager,
);

const channels = new ChannelManager(
  nodeId,
  cluster.transport,
  cluster.clusterManager,
);

const router = new MessageRouter(
  nodeId,
  cluster.transport,
  presence,
  channels,
  cluster.pubsub,
);

// --- Local delivery — wire MessageRouter to ConnectionManager ---
router.on('local-delivery', ({ clientId, message }) => {
  connections.getConnection(clientId)
    ?.send(message);
});

router.on('local-broadcast', ({ clientIds, message }) => {
  for (const id of clientIds) {
    connections.getConnection(id)?.send(message);
  }
});

router.on('delivery-failed', ({ target, reason }) => {
  logger.warn(`Delivery failed to ${target}: ${reason}`);
});
```

---

## WebSocket connect / disconnect

Track which channels each client has joined locally so they can be cleaned up
on disconnect (`ChannelManager` does not have a bulk-leave API):

```typescript
const wss = new WebSocketServer({ port: 8080 });
const clientChannels = new Map<string, Set<string>>(); // clientId → channel IDs

wss.on('connection', (ws, req) => {
  const clientId = generateId();

  // 1. Create local connection
  connections.createConnection(
    clientId,
    (msg) => ws.send(JSON.stringify(msg)),
    { userId: req.headers['x-user-id'] as string },
  );

  // 2. Register in cluster-wide presence
  presence.trackClient(clientId, { nodeId });
  clientChannels.set(clientId, new Set());

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    handleInbound(clientId, msg);
  });

  ws.on('close', () => {
    // 3. Leave every channel the client had joined
    for (const channelId of clientChannels.get(clientId) ?? []) {
      channels.leaveChannel(channelId, clientId);
    }
    clientChannels.delete(clientId);
    // 4. Remove from presence and local connection table
    presence.untrackClient(clientId);
    connections.removeConnection(clientId);
  });
});
```

---

## Inbound message routing

```typescript
function handleInbound(clientId: string, msg: any) {
  switch (msg.type) {
    case 'join-channel':
      channels.joinChannel(msg.channelId, clientId);  // (channelId, clientId)
      clientChannels.get(clientId)?.add(msg.channelId);
      break;

    case 'leave-channel':
      channels.leaveChannel(msg.channelId, clientId);
      clientChannels.get(clientId)?.delete(msg.channelId);
      break;

    case 'channel-message':
      // Send to everyone in the channel, except the sender
      router.sendToChannel(msg.channelId, msg.payload, clientId);
      break;

    case 'direct-message':
      // Locate recipient on any node; deliver locally or via transport
      router.sendToClient(msg.recipientId, msg.payload);
      break;
  }
}
```

---

## Outbound — send from server to clients

```typescript
// To a specific client (any node)
await router.sendToClient('client-xyz', { type: 'notification', text: '...' });

// To all members of a channel
await router.sendToChannel('room:42', { type: 'system', text: 'user joined' });

// To all online clients (optionally filtered)
await router.broadcast(
  { type: 'announcement', text: 'Server restart in 5 min' },
  (entry) => entry.metadata?.tier === 'premium',   // optional filter
);

// Publish to a PubSub topic (e.g. for server-to-server event fan-out)
await router.publishToTopic('events:game-state', gameState);
```

---

## Shutdown

```typescript
presence.destroy();
connections.closeAll();
await cluster.stop();
```

---

## Related pattern docs

- [`connection-manager.md`](./connection-manager.md) — local connection lifecycle and tag-based broadcast
- [`presence-manager.md`](./presence-manager.md) — cluster-wide client presence tracking
- [`channel-manager.md`](./channel-manager.md) — channel membership and cross-node fan-out
- [`message-router.md`](./message-router.md) — routing decision table and stats
- [`pubsub-manager.md`](./pubsub-manager.md) — topic-based fan-out for server events
