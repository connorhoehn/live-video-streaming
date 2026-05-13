# Channel Manager

`ChannelManager` manages named channel membership across a cluster. Each
channel has one authoritative owner (determined by the consistent hash ring)
that holds the canonical member set and coordinates broadcasts. Non-owner nodes
forward join/leave/broadcast operations to the owner and maintain a local copy
of the channel state for read queries.

`MessageRouter` is a thin orchestration layer on top of `PresenceManager`,
`ChannelManager`, and `PubSubManager` that unifies all outbound message paths
behind a single API.

---

## ChannelManager

### When to use

| Scenario | Guidance |
|---|---|
| WebSocket rooms, game lobbies, chat channels | `createChannel` → `joinChannel` → `broadcastToChannel` |
| Enforce a max-member cap per channel | `ChannelConfig.maxMembers` — throws on overflow |
| React when this node becomes channel owner | `on('ownership-gained')` — re-establish local state |
| Clean up empty ephemeral channels automatically | `enableAutoCleanup: true` (default) |
| Persistent channels (survive when empty) | `config.persistent: true` |

### Construction

```ts
import { ChannelManager } from 'distributed-core';

const channels = new ChannelManager(
  cluster.localNodeId,
  transport,
  clusterManager,
  {
    enableAutoCleanup: true,   // default
    cleanupInterval: 60_000,   // sweep empty non-persistent channels every 60s (default)
    defaultMaxMembers: 10_000, // default
  },
);
```

### Channels

```ts
// Create a channel (idempotent if already known locally)
const info = channels.createChannel('lobby-1', {
  maxMembers: 500,
  persistent: false,    // destroyed when empty + cleanupInterval elapses
  metadata: { game: 'chess' },
});
// info: { id, ownerNodeId, members (Set), config, createdAt, lastActivity }

// Destroy explicitly
channels.destroyChannel('lobby-1');
```

### Membership

```ts
// Join — auto-creates the channel if unknown; throws if maxMembers is reached
channels.joinChannel('lobby-1', 'client-abc');

// Leave
channels.leaveChannel('lobby-1', 'client-abc');

// Read member list
const members = channels.getMembers('lobby-1');  // string[]

// Get full channel info
const channel = channels.getChannel('lobby-1');  // ChannelInfo | undefined
```

### Ownership

```ts
// Which node owns this channel?
const ownerNodeId = channels.getChannelOwner('lobby-1');  // string | null

// Is this node the owner?
const mine = channels.isOwner('lobby-1');  // boolean

// All channels owned by this node
const ownedChannels = channels.getOwnedChannels();  // ChannelInfo[]
```

Ownership is derived from `cluster.hashRing.getNode(channelId)` — it changes
automatically when the ring topology changes (node join/leave). When ownership
transfers, the previous owner sends a full channel-state sync to the new owner
before emitting `ownership-lost`.

### Broadcasting

```ts
// Send a payload to all members of a channel (across all nodes)
await channels.broadcastToChannel('lobby-1', { type: 'game-start' });

// Exclude the sender's client ID
await channels.broadcastToChannel('lobby-1', { type: 'chat', text: 'hi' }, 'client-abc');
```

Listeners on every node receive a `channel-broadcast` event and are responsible
for forwarding the payload to their local WebSocket connections.

### Events

```ts
channels.on('channel-created', (info: ChannelInfo) => { });
channels.on('channel-destroyed', ({ channelId }: { channelId: string }) => { });

// Use canonical names (old names are still emitted during deprecation window)
channels.on('member:joined', ({ channelId, clientId }) => {
  sendToClient(clientId, { type: 'user-joined', channelId });
});
channels.on('member:left', ({ channelId, clientId }) => { });

// Ownership handoff
channels.on('ownership-gained', ({ channelId, previousOwner }) => {
  // This node is now authoritative for this channel
});
channels.on('ownership-lost', ({ channelId, newOwner }) => {
  // State has been synced to newOwner; stop serving reads
});

// Broadcast received from a remote node
channels.on('channel-broadcast', ({ channelId, payload, excludeClientId }) => {
  for (const clientId of channels.getMembers(channelId)) {
    if (clientId !== excludeClientId) {
      localWebSocketSend(clientId, payload);
    }
  }
});
```

### Stats and lifecycle

```ts
const stats = channels.getStats();
// { totalChannels, ownedChannels, totalMembers, averageMembersPerChannel }

// On shutdown — removes transport listener, clears maps, removes EventEmitter listeners
channels.destroy();
```

---

## MessageRouter

`MessageRouter` composes `PresenceManager`, `ChannelManager`, and
`PubSubManager` into a single outbound-message API. All routing decisions
(locate client node, fan out to channels, publish to topics) are handled
internally.

### Construction

```ts
import { MessageRouter } from 'distributed-core';

const router = new MessageRouter(
  cluster.localNodeId,
  transport,
  presence,   // PresenceManager
  channels,   // ChannelManager
  pubsub,     // PubSubManager
);
```

### Routing messages

```ts
// To a specific client — Presence locates the node
const delivered = await router.sendToClient('client-abc', { type: 'notification', body: '...' });
// false → client not found; emits 'delivery-failed'

// To all members of a channel
await router.sendToChannel('lobby-1', { type: 'game-start' }, /* excludeClientId */ 'client-abc');

// To all online clients (with optional filter)
await router.broadcast({ type: 'maintenance', message: 'back soon' });
// or filter by metadata:
await router.broadcast(
  { type: 'regional-alert' },
  (entry) => entry.metadata.region === 'eu-west-1',
);

// Publish to a PubSub topic
await router.publishToTopic('events:audit', { action: 'login', userId: 'u-42' });
```

### Events

```ts
// Client is on this node — deliver directly to the WebSocket
router.on('local-delivery', ({ clientId, message }) => {
  localSocketMap.get(clientId)?.send(JSON.stringify(message));
});

// Broadcast payload for local clients
router.on('local-broadcast', ({ clientIds, message }) => {
  for (const id of clientIds) {
    localSocketMap.get(id)?.send(JSON.stringify(message));
  }
});

// sendToClient could not find the client
router.on('delivery-failed', ({ target, reason }) => {
  logger.warn('delivery failed', { target, reason });
});
```

### Stats

```ts
const stats = router.getStats();
// {
//   messagesToClients: 1204,
//   messagesToChannels: 87,
//   broadcasts: 3,
//   topicPublishes: 451,
//   deliveryFailures: 2,
// }
```

---

## EvictionTimer

`EvictionTimer<K>` is a utility that fires a callback after a configurable idle
period. Use it to clean up channels, sessions, or subscriptions that have been
quiet for too long.

```ts
import { EvictionTimer } from 'distributed-core';

// Evict empty channels after 30 seconds of no activity
const eviction = new EvictionTimer<string>(30_000);

// Schedule (or reschedule) on each join/leave
eviction.schedule('lobby-1', async (channelId) => {
  if (channels.getMembers(channelId).length === 0) {
    channels.destroyChannel(channelId);
  }
});

// Cancel if the channel becomes active again
eviction.cancel('lobby-1');

// Cancel all pending timers (e.g. on shutdown)
eviction.cancelAll();

// Inspect
const isPending = eviction.isScheduled('lobby-1');
const count = eviction.pendingCount;
```

`schedule()` cancels any existing timer for the key before setting a new one —
safe to call on every activity event. Timers are `.unref()`d and do not keep
the process alive.

---

## Operational notes

- **`ChannelManager` ownership is hash-ring-derived.** It recomputes on every
  `membership-updated` event. Rapid join/leave cycles can trigger frequent
  ownership transfers; tune gossip intervals to avoid churn.
- **`broadcastToChannel` is a fire-and-forget fan-out.** All alive peers
  receive a `channel-broadcast` event and are responsible for local delivery.
  There is no delivery acknowledgement.
- **`MessageRouter.broadcast` groups clients by node.** It sends one transport
  message per peer node, not one per client. This keeps broadcast overhead O(N
  nodes), not O(N clients).
- **`MessageRouter` has no lifecycle.** It holds no timers and no subscriptions.
  Destroying the underlying `PresenceManager`, `ChannelManager`, and
  `PubSubManager` is sufficient.
- **Channel state is not persisted.** `ChannelManager` state is in-memory.
  On restart, channels are rebuilt as clients rejoin. Use `persistent: true`
  only to prevent auto-cleanup during idle periods — it does not survive a
  process restart.
