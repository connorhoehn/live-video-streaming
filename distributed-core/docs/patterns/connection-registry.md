# Connection Registry

Use `ConnectionRegistry` to track live connections across a distributed
cluster — each connection is owned by one node, visible to all nodes, and
automatically evicted after a configurable TTL unless heartbeated.

## When to use

| Scenario | Guidance |
|---|---|
| WebSocket / SSE connections per-node with cluster-wide lookup | `ConnectionRegistry` |
| Short-lived HTTP connections with no cross-node lookup | A plain local `Map` is sufficient |
| Long-lived connections that survive brief disconnects | `allowReconnect: true` |
| Connections needing sub-second failure detection | Pair with `FailureDetector` for node-crash events |

## Instantiation

`ConnectionRegistry` wraps an `EntityRegistry` — the entity layer provides
the cluster-wide gossip and conflict-resolution semantics.

```ts
import { ConnectionRegistry, EntityRegistry, MetricsRegistry } from 'distributed-core';

// EntityRegistry is typically created and started by ClusterManager;
// in tests you can create one directly.
const entityRegistry = new EntityRegistry('node-a');
const metrics = new MetricsRegistry();

const registry = new ConnectionRegistry(
  entityRegistry,
  'node-a',             // localNodeId — this process's identity
  {
    ttlMs: 60_000,      // evict connection after 60s of no heartbeat
    allowReconnect: false, // default: duplicate register() throws
    metrics,            // optional; wires connection.* counters/gauges
  }
);

await registry.start(); // starts EntityRegistry + wires entity events
// ... serve connections ...
await registry.stop();  // cancels all pending eviction timers, stops registry
```

## Register and unregister

```ts
// Register a new connection — returns ConnectionHandle
const handle = await registry.register('conn-abc', {
  userId: 'user-42',
  protocol: 'ws',
});
// handle.connectionId  → 'conn-abc'
// handle.nodeId        → 'node-a'  (this node)
// handle.registeredAt  → Date.now()
// handle.expiresAt     → registeredAt + ttlMs (if ttlMs is set)
// handle.metadata      → { userId: 'user-42', protocol: 'ws' }

// Unregister on clean close
await registry.unregister('conn-abc');
```

Duplicate `register()` for the same `connectionId` throws unless
`allowReconnect: true` is set (see below).

## Heartbeat — extend TTL

Call `heartbeat()` on every application-level keep-alive or incoming message
to reset the eviction timer:

```ts
ws.on('message', (msg) => {
  registry.heartbeat('conn-abc'); // resets TTL to now + ttlMs
  handleMessage(msg);
});
```

`heartbeat()` is a no-op when `ttlMs` is not set or when the connection is
not currently scheduled for eviction.

## Locate a connection cluster-wide

```ts
// Which node owns this connection? Returns null if unknown.
const ownerNodeId: string | null = registry.locate('conn-abc');
if (ownerNodeId === null) {
  throw new Error('conn-abc not found in cluster');
}
if (ownerNodeId !== localNodeId) {
  // Proxy the request to ownerNodeId
  await proxyTo(ownerNodeId, request);
}
```

## allowReconnect — merge metadata + reset TTL

Set `allowReconnect: true` when the same `connectionId` can reconnect
(e.g. a client with a stable session ID that drops and reconnects quickly):

```ts
const registry = new ConnectionRegistry(entityRegistry, 'node-a', {
  ttlMs: 30_000,
  allowReconnect: true,
});

// First connect
await registry.register('session-xyz', { transport: 'ws' });

// Client drops and reconnects — same connectionId
const handle = await registry.register('session-xyz', { transport: 'ws', resumed: true });
// → emits 'connection:reconnected' (not 'connection:registered')
// → metadata is merged: { transport: 'ws', resumed: true }
// → TTL timer is reset to now + 30_000

// RemoteOwnerError is thrown if 'session-xyz' is owned by a different node.
```

## Events

Listen on the `ConnectionRegistry` instance (it extends `EventEmitter`):

| Event | Payload | When |
|---|---|---|
| `connection:registered` | `ConnectionHandle` | Fresh registration on this node |
| `connection:reconnected` | `ConnectionHandle` | Reconnect (when `allowReconnect: true`) |
| `connection:unregistered` | `connectionId: string` | Explicit `unregister()` call |
| `connection:expired` | `connectionId: string` | TTL elapsed without a heartbeat |

```ts
registry.on('connection:registered', (handle) => {
  console.log('new connection', handle.connectionId, 'on', handle.nodeId);
});

registry.on('connection:expired', (connectionId) => {
  cleanupLocalState(connectionId);
});
```

## Node-failure cleanup

Wire `handleRemoteNodeFailure` into your failure-detection path to evict all
connections that were owned by a crashed node:

```ts
import { FailureDetector } from 'distributed-core';

failureDetector.on('node:suspected', async ({ nodeId }) => {
  const cleaned = await registry.handleRemoteNodeFailure(nodeId);
  console.log(`cleaned ${cleaned} connections from failed node ${nodeId}`);
  // Each cleaned connection emits 'connection:expired'
});
```

`handleRemoteNodeFailure` applies a `DELETE` `EntityUpdate` for each victim
and emits `'connection:expired'` per connection. It only iterates connections
visible in the local gossip view — other nodes do the same for their views.

## Inspect registry state

```ts
// Connections owned by this node
const local: ConnectionHandle[] = registry.getLocalConnections();

// All connections visible in the cluster (gossip view)
const all: ConnectionHandle[] = registry.getAllConnections();

// Quick stats
const { local: localCount, total, pendingExpiry } = registry.getStats();
console.log(`${localCount} local, ${total} total, ${pendingExpiry} pending eviction`);
```

## Cluster synchronization — applyRemoteUpdate

When your transport layer delivers a gossip `EntityUpdate` from a peer, feed
it into the registry to keep the local view consistent:

```ts
gossipTransport.on('update', async (update: EntityUpdate) => {
  const applied = await registry.applyRemoteUpdate(update);
  // applied=true → local view updated; applied=false → conflict, update was ignored
});
```

This is usually handled automatically when `ConnectionRegistry` is wired into
a full `ClusterManager`; call it manually only in custom gossip transports.

## Metrics emitted

When a `MetricsRegistry` is passed in the config, the following `dc_*` metrics
are updated on every registry operation:

| Metric | Type | When incremented/updated |
|---|---|---|
| `connection.registered.count` | counter | `register()` succeeds (fresh) |
| `connection.unregistered.count` | counter | `unregister()` succeeds |
| `connection.expired.count` | counter | TTL eviction fires |
| `connection.active.gauge` | gauge | After each register/unregister/expire |

## Full lifecycle example

```ts
const registry = new ConnectionRegistry(entityRegistry, nodeId, {
  ttlMs: 45_000,
  allowReconnect: true,
  metrics,
});

await registry.start();

// WebSocket upgrade handler
app.on('upgrade', async (req, socket) => {
  const connId = req.headers['x-session-id'] as string;
  const handle = await registry.register(connId, { ip: req.socket.remoteAddress });

  const ws = upgradeToWebSocket(socket);
  ws.on('message', () => registry.heartbeat(connId));
  ws.on('close', () => registry.unregister(connId));
});

// Cluster-wide locate for routing
router.get('/connections/:id', async (req, res) => {
  const owner = registry.locate(req.params.id);
  if (!owner) return res.status(404).end();
  if (owner !== nodeId) return proxyRequest(owner, req, res);
  serveLocally(req.params.id, res);
});

process.on('SIGTERM', async () => {
  await registry.stop();
});
```

---

## See also

- [`connection-manager.md`](./connection-manager.md) — local connection lifecycle, tag-based broadcast, idle cleanup
- [`gateway-layer.md`](./gateway-layer.md) — full gateway assembly (ConnectionManager + Presence + Channel + MessageRouter)
