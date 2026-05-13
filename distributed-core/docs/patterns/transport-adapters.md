# Transport Adapters

Five adapters cover different network protocols. Four are cluster-internal
transports (implement `Transport`) and one is a standalone WebSocket server
for application clients:

| Adapter | Protocol | Use when |
|---|---|---|
| `HTTPAdapter` | HTTP/HTTPS | Default cluster transport; stateless, easy to deploy behind proxies |
| `TCPAdapter` | TCP / TLS | Persistent connections, lower per-message overhead, high throughput |
| `UDPAdapter` | UDP | Best-effort gossip / heartbeats; supports multicast and broadcast |
| `WebSocketAdapter` | WS / WSS | Bidirectional cluster transport; useful where HTTP upgrade is already available |
| `ClientWebSocketAdapter` | WebSocket | External-client connections (browser, mobile, CLI) |

The first four implement `Transport` and are used by `ClusterManager`.
`ClientWebSocketAdapter` has no cluster dependency.

---

These are not interchangeable — the cluster transport adapters implement
`Transport` (used by `ClusterManager`), while `ClientWebSocketAdapter` is a
standalone WebSocket server with no cluster dependency.

---

## HTTPAdapter — inter-node HTTP(S) transport

`HTTPAdapter` implements the `Transport` interface. It starts an HTTP (or HTTPS)
server to receive inbound cluster messages, and uses connection-pooled HTTP
agents to send outbound `Message` objects to peers by `NodeId`.

```ts
import { HTTPAdapter } from 'distributed-core';
import type { HTTPAdapterConfig } from 'distributed-core';

const adapter = new HTTPAdapter('node-1', {
  port: 7000,
  host: '0.0.0.0',
  useHttps: false,             // true → wraps with https.createServer
  timeout: 10_000,             // per-request socket timeout ms
  maxConnections: 100,         // max concurrent inbound connections
  maxBodyBytes: 1_048_576,     // max inbound body size (1 MiB default) — DoS guard
  cors: false,                 // enable CORS headers (for browser-based nodes)
  enableLogging: false,        // verbose request logging
});

await adapter.start();

// Register the inbound message handler (called by ClusterManager)
adapter.onMessage((message) => {
  console.log('received', message.type, 'from', message.from);
});

// Send a Message to another node
await adapter.send(message, 'node-2');

// Inspect connected peers
const nodes: string[] = adapter.getConnectedNodes();

// Stats
const stats = adapter.getStats();
// { messagesReceived, messagesSent, requestsHandled, errors }

await adapter.stop();
```

### TLS

```ts
const tlsAdapter = new HTTPAdapter('node-1', {
  port: 7443,
  useHttps: true,
  tlsOptions: {
    key: fs.readFileSync('./certs/server.key'),
    cert: fs.readFileSync('./certs/server.cert'),
    ca: fs.readFileSync('./certs/ca.cert'),
  },
});
```

### Built-in resilience

`HTTPAdapter` embeds a `CircuitBreaker` and `RetryManager` on the send path.
Transient transport errors are retried before the call fails. The circuit
breaker opens after a threshold of consecutive failures to a peer, preventing
a single misbehaving node from saturating the connection pool.

---

## ClientWebSocketAdapter — external-client WebSocket server

`ClientWebSocketAdapter` runs a WebSocket server for application-layer clients
(browsers, mobile apps, CLIs) — completely separate from the cluster transport.
Clients do not participate in gossip or cluster membership.

```ts
import { ClientWebSocketAdapter } from 'distributed-core';
import type { ClientWebSocketAdapterOptions } from 'distributed-core';

const ws = new ClientWebSocketAdapter({
  port: 8080,
  host: '0.0.0.0',
  path: '/ws',              // default: no path restriction
  maxConnections: 1000,     // reject beyond this limit (default: 10000)
  pingInterval: 30_000,     // keep-alive ping cadence ms (default: 30 s)
  enableCompression: true,  // per-message deflate (default: true)
  enableLogging: false,
});

await ws.start();
```

### Sending to clients

```ts
import type { ClientMessage } from 'distributed-core';

// Send to a specific client
const sent: boolean = ws.sendToClient(clientId, {
  type: 'room.state',
  data: { members: ['alice', 'bob'] },
});

// Broadcast to all connected clients
const deliveredCount: number = ws.broadcast({
  type: 'cluster.notification',
  data: { message: 'Maintenance in 5 minutes' },
}, /* excludeClientId? */ undefined);

// Broadcast to a subset matching a predicate
ws.broadcastToMatching(
  { type: 'room.event', data: payload },
  (conn) => conn.metadata['roomId'] === 'room-42',
);
```

### Connection management

```ts
// Inspect connections
const ids: string[] = ws.getConnectedClients();
const count: number = ws.getConnectionCount();
const info = ws.getConnectionInfo(clientId);
// info: { id, ws, isActive, lastActivity, metadata }

// Attach custom metadata to a connection
// (set via connection.metadata in your 'connection' handler)

// Disconnect a specific client
ws.disconnectClient(clientId, 1000, 'Session expired');
```

### Events

```ts
ws.on('connection', (connection: ClientConnection) => {
  // connection.id — auto-assigned client ID
  // Attach metadata here: connection.metadata.userId = ...
});

ws.on('message', (clientId: string, message: ClientMessage) => {
  // Inbound message from a client
  console.log(`message from ${clientId}`, message.type, message.data);
});

ws.on('disconnect', (clientId: string, code: number, reason: string) => { });
ws.on('error', (clientId: string, error: Error) => { });
ws.on('send-error', ({ clientId, error, message }) => { });
ws.on('max-connections', () => { });  // fired when a connection is rejected
```

### Shutdown

```ts
await ws.stop(); // closes all connections gracefully, then stops the server
```

---

## Operational notes

- **`HTTPAdapter` is the cluster transport.** Pass it to `ClusterManager` (or
  `createCluster`). Do not use it for application-layer client connections.
- **`ClientWebSocketAdapter` has no cluster dependency.** It can run
  standalone alongside any cluster setup — it doesn't need `ClusterManager`
  to function.
- **`maxBodyBytes` protects `HTTPAdapter` from DoS.** Requests exceeding the
  limit are rejected with HTTP 413 before parsing. Default 1 MiB is
  appropriate for typical cluster message payloads.
- **`pingInterval` on `ClientWebSocketAdapter`** sends WebSocket ping frames to
  detect stale connections. Clients that don't respond within `pingInterval`
  are disconnected.

---

## TCPAdapter — persistent TCP/TLS connections

`TCPAdapter` implements `Transport` over persistent TCP connections. Use it
when you need lower per-message overhead than HTTP (no HTTP framing) and can
afford to manage persistent sockets.

```ts
import { TCPAdapter } from 'distributed-core';

const tcp = new TCPAdapter('node-1', {
  port: 9090,
  host: '0.0.0.0',
  maxConnections: 100,
  connectionTimeout: 5_000,
  keepAliveInterval: 30_000,
  enableNagle: false,         // disable Nagle for lower latency (default: false)
  tlsOptions: {               // optional TLS
    key: fs.readFileSync('./certs/server.key'),
    cert: fs.readFileSync('./certs/server.cert'),
  },
});

await tcp.start();
tcp.onMessage((message) => { /* handle */ });
await tcp.send(message, 'node-2');
await tcp.stop();
```

Messages are newline-delimited JSON (`\n\n` delimiter), max 64 KB per message.
The adapter embeds `CircuitBreaker` and `RetryManager` on the send path, same
as `HTTPAdapter`.

---

## UDPAdapter — best-effort datagram transport

`UDPAdapter` implements `Transport` over UDP datagrams. Use it for gossip,
heartbeats, or other traffic that tolerates packet loss and doesn't need
connection state.

```ts
import { UDPAdapter } from 'distributed-core';

const udp = new UDPAdapter('node-1', {
  port: 9091,
  host: '0.0.0.0',
  maxPacketSize: 65_507,   // default UDP packet limit
  timeout: 5_000,
  enableBroadcast: false,  // allow sends to 255.255.255.255
  enableMulticast: false,  // enable multicast group membership
  multicastAddress: '239.255.0.1',  // multicast group (if enabled)
  multicastPort: 9092,
});

await udp.start();
udp.onMessage((message) => { /* handle */ });
await udp.send(message, 'node-2');  // unicast
await udp.stop();
```

Multicast mode is useful for discovery: all nodes in the multicast group
receive a single UDP packet. Enable it at construction; the adapter joins the
group automatically on `start()`.

---

## WebSocketAdapter — bidirectional WS/WSS cluster transport

`WebSocketAdapter` implements `Transport` over WebSocket connections. Use it
when you want persistent, bidirectional cluster connections over the WS
protocol — for example when your infrastructure already terminates TLS via a
proxy and upgrades connections to WebSocket before routing to nodes.

```ts
import { WebSocketAdapter } from 'distributed-core';

const ws = new WebSocketAdapter({ id: 'node-1' }, {
  port: 8090,
  host: '0.0.0.0',
  maxConnections: 100,
  pingInterval: 30_000,    // keep-alive ping cadence ms
  pongTimeout: 10_000,     // disconnect if pong not received within this window
  upgradeTimeout: 5_000,   // reject upgrades that stall
  enableCompression: true, // per-message deflate
  enableLogging: false,
  tlsOptions: {            // optional WSS
    key:  fs.readFileSync('./certs/server.key'),
    cert: fs.readFileSync('./certs/server.cert'),
  },
});

await ws.start();
ws.onMessage((message) => { /* handle */ });
await ws.send(message, { id: 'node-2' });

const stats = ws.getStats();
// { isStarted, activeConnections, totalConnections, port, host }

const peers: NodeId[] = ws.getConnectedNodes(); // only ACTIVE connections

await ws.stop();
```

The adapter embeds `CircuitBreaker` and `RetryManager` on the send path,
identical to `HTTPAdapter` and `TCPAdapter`.

---

## See also

- `src/transport/adapters/HTTPAdapter.ts` — circuit-breaker and retry internals
- `src/transport/adapters/TCPAdapter.ts`
- `src/transport/adapters/UDPAdapter.ts`
- `src/transport/adapters/WebSocketAdapter.ts`
- `src/transport/adapters/ClientWebSocketAdapter.ts`
- `docs/patterns/cluster-setup.md` — wiring a Transport into ClusterManager
- `docs/patterns/peer-messaging.md` — higher-level peer-to-peer messaging on top of Transport
