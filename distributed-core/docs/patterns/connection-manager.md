# Pattern — local connection management (ConnectionManager)

`ConnectionManager` tracks all WebSocket/TCP connections on this node. It
maintains tag-based indexes so you can look up connections by room, user, or
any other attribute without scanning all connections.

For cluster-wide connection tracking (lookup across multiple nodes), use
[`ConnectionRegistry`](./connection-registry.md) on top of `ConnectionManager`.

---

## When to use

| Scenario | Primitive |
|---|---|
| Route messages to connections on this node | `ConnectionManager` |
| Look up connections on other nodes | `ConnectionRegistry` |
| Broadcast to a subset of local connections (by room, user, tier) | `ConnectionManager.broadcastByTag` |
| Idle-connection eviction | `ConnectionManager.cleanup` + `EvictionTimer` |

---

## Construction

```typescript
import { ConnectionManager } from 'distributed-core';

const manager = new ConnectionManager({
  heartbeatInterval: 30_000,  // ms between keep-alive pings (default)
  timeoutMs:         60_000,  // close connection if silent for this long (default)
  maxMessageSize:  65_536,    // 64 KB; reject oversized messages (default)
});
```

---

## Wire a WebSocket connection

Call `createConnection` when a client connects; `removeConnection` when it
disconnects:

```typescript
wsServer.on('connection', (ws, req) => {
  const connId = generateId();

  const conn = manager.createConnection(
    connId,
    (msg) => ws.send(JSON.stringify(msg)),  // sendFn — how to deliver to this client
    { userId: req.headers['x-user-id'] },   // initial SessionMetadata
  );

  ws.on('message', (raw) => conn.receive(JSON.parse(raw.toString())));
  ws.on('close',   ()    => manager.removeConnection(connId));
});
```

---

## Tags — index-based routing

Tags are key/value pairs stored on a connection's `Session`. Updating a tag
automatically maintains the index; queries use the index without scanning all
connections:

```typescript
// Set tags when the client joins a room
conn.session.setTag('room', 'room:42');
conn.session.setTag('tier', 'premium');

// Lookup — returns only active connections with that tag pair
const roomConns = manager.getConnectionsByTag('room', 'room:42');

// Match all active connections that have the 'room' tag (any value)
const allRoomConns = manager.getAllConnectionsWithTag('room');
```

---

## Broadcast

```typescript
// All active connections
manager.broadcast({ type: 'server-announcement', text: 'maintenance in 5 min' });

// All connections in room:42, excluding the sender
manager.broadcastByTag('room', 'room:42', { type: 'chat', text: 'hello' }, senderConnId);

// Multi-tag match — all premium users in room:42
manager.broadcastByTags(
  { room: 'room:42', tier: 'premium' },
  { type: 'exclusive-event' },
);

// Returns the number of connections the message was sent to
const sent = manager.broadcastToUser(userId, { type: 'dm', text: '...' });
```

---

## Listen for events

```typescript
manager.on('connection-created', (conn) => {
  logger.info(`New connection ${conn.id}`);
});

manager.on('connection-removed', (connId) => {
  logger.info(`Connection ${connId} closed`);
});

manager.on('message-received', ({ connectionId, message }) => {
  // handle inbound messages forwarded from individual connections
  dispatcher.dispatch(connectionId, message);
});

manager.on('broadcast-error', ({ connectionId, error }) => {
  logger.warn(`Failed to send to ${connectionId}`, error);
});
```

---

## Idle-connection cleanup

`cleanup()` closes and removes connections that have been idle longer than
`maxIdleTime` (default 5 minutes):

```typescript
// Call periodically — e.g. every 60 seconds
setInterval(() => {
  const removed = manager.cleanup(300_000); // 5 min idle threshold
  logger.info(`Evicted ${removed} idle connections`);
}, 60_000);
```

For finer-grained activity-based eviction, combine with
[`EvictionTimer`](./eviction-timer.md):

```typescript
const eviction = new EvictionTimer<string>(300_000);

manager.on('message-received', ({ connectionId }) => {
  eviction.schedule(connectionId, async (id) => {
    manager.removeConnection(id);
  });
});
```

---

## Introspection

```typescript
const stats = manager.getStats();
// {
//   totalConnections: 42,
//   activeConnections: 40,
//   uniqueUsers: 28,
// }

const session = manager.getSession('conn-xyz');
const conn    = manager.getConnection('conn-xyz');
```

---

## Shutdown

```typescript
// Close all connections and emit 'connection-removed' for each
manager.closeAll();
```

---

## ConnectionManager vs. ConnectionRegistry

| Concern | Primitive |
|---|---|
| Manage connections on this node; tag-based routing | `ConnectionManager` |
| Cluster-wide connection index; cross-node lookup | `ConnectionRegistry` |
| Cross-node TTL and reconnect tracking | `ConnectionRegistry` with `allowReconnect` |

In a typical gateway, `ConnectionManager` handles the transport layer while
`ConnectionRegistry` (backed by an `EntityRegistry`) mirrors the data for
cross-node routing decisions.

---

## Source

`src/connections/ConnectionManager.ts`  
`src/connections/Connection.ts`  
`src/connections/Session.ts`
