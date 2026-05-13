# Pattern: Resource Routing and Placement

**Primitives:** `ResourceRouter`, `HashPlacement`, `LeastLoadedPlacement`,
`ZoneSpreadPlacement`, `AutoReclaimPolicy`, `ForwardingRouter`

**When to use:** You have stateful resources (rooms, streams, sessions, jobs)
that must live on a single node at a time, and any node in the cluster may
receive a request for any resource. You need to route that request to the
owning node — and recover cleanly when the owning node leaves.

---

## Placement strategy selection

| Strategy | Use when |
|---|---|
| `LocalPlacement` (default) | Each node owns its own resources exclusively (e.g. each node handles its own WebSocket clients). No forwarding needed. |
| `HashPlacement` | Requests arrive at any node; the same resourceId should always land on the same node while membership is stable. Good for rooms, stream keys. |
| `LeastLoadedPlacement` | Work distribution — assign each new job to the node currently carrying the fewest resources. |
| `ZoneSpreadPlacement` | Replication — place N replicas in N distinct availability zones for durability. |

---

## Core composition

```typescript
import {
  ResourceRouter, HashPlacement, AutoReclaimPolicy,
  ForwardingRouter, HttpForwardingTransport,
} from 'distributed-core';

// 1. Build the router with a placement strategy
const router = new ResourceRouter(localNodeId, entityRegistry, cluster, {
  placement: new HashPlacement(), // deterministic: same roomId → same node
  metrics,
});
await router.start();

// 2. Claim ownership of a resource on this node
await router.claim('room-abc', { metadata: { createdAt: Date.now() } });

// 3. Route any request to the owning node
const target = await router.route('room-abc');
// target.isLocal === true  → handle locally
// target.isLocal === false → forward to target.address:target.port

// 4. Release when done
await router.release('room-abc');
```

### Transparent forwarding with ForwardingRouter

When `route()` returns a remote target, `ForwardingRouter` handles the hop:

```typescript
const transport = new HttpForwardingTransport({ timeoutMs: 5000 });
const fwd = new ForwardingRouter(router, transport, { retries: 1 });

// Resolves locally if this node owns 'room-abc'; forwards via HTTP otherwise.
// Throws UnroutableResourceError if no owner is found.
const result = await fwd.call('room-abc', '/rooms/abc/publish', payload);
```

---

## Ownership transfer

Use `transfer()` when you want to deliberately migrate a resource to another
node (e.g. before draining this node for a deploy):

```typescript
const candidates = cluster.getAliveMembers().map(m => m.id);
const targetNodeId = new HashPlacement().selectNode('room-abc', localNodeId, candidates);
await router.transfer('room-abc', targetNodeId);
// Emits resource:transferred on both nodes once the registry is updated.
```

---

## Handling node failures — AutoReclaimPolicy

When a node leaves, `ResourceRouter` emits `resource:orphaned` for every
resource it owned. Wire `AutoReclaimPolicy` to re-claim those resources
automatically, with jitter to prevent a thundering herd across surviving nodes:

```typescript
const reclaim = new AutoReclaimPolicy(router, {
  strategy: new HashPlacement(),  // same strategy as the router
  jitterMs: 500,                  // random delay [0, 500ms] per resource
  maxClaimAttempts: 3,
  metrics,

  // Optional: re-acquire external state before emitting reclaim:succeeded
  onReclaim: async (resourceId, handle) => {
    await roomStateStore.restore(resourceId);
  },
});
await reclaim.start();

reclaim.on('reclaim:succeeded', ({ resourceId }) => {
  console.log(`now own ${resourceId}`);
});
reclaim.on('reclaim:failed', ({ resourceId, error }) => {
  // Alert — this resource has no owner
});
```

`AutoReclaimPolicy` listens to `router`'s `resource:orphaned` events; no
other wiring is needed.

---

## Multi-AZ replication with ZoneSpreadPlacement

For durable resources that need N replicas across N zones:

```typescript
import { ZoneSpreadPlacement, ConsistentHashRing } from 'distributed-core';

const ring = new ConsistentHashRing(150);
aliveNodes.forEach(n => ring.addNode(n.id));

const spread = new ZoneSpreadPlacement(ring, zoneTopology);
const { nodes, zones, degraded } = spread.resolve('stream-xyz', 3);
// nodes[0..2] → one node per zone (or degraded if <3 zones healthy)
```

`degraded === true` means fewer distinct zones were available than requested
replicas — alert and consider pausing writes until zone health recovers.

---

## ForwardingServer — HTTP server that receives forwarded requests

`ForwardingServer` is the server-side counterpart to `HttpForwardingTransport`.
Deploy it on every node so that forwarded requests from `ForwardingRouter`
arrive and are dispatched to your local handler.

```ts
import { ForwardingServer } from 'distributed-core';
import type { ForwardingHandler } from 'distributed-core';

const handler: ForwardingHandler = async (resourceId, path, payload) => {
  // Called when a remote node forwarded a request for `resourceId`
  const room = localRoomMap.get(resourceId);
  if (!room) throw new Error(`room ${resourceId} not found locally`);
  return room.handle(path, payload);
};

const server = new ForwardingServer(router, handler, {
  port: 8080,
  host: '0.0.0.0',         // default
  pathPrefix: '/forward',   // default — must match HttpForwardingTransport.pathPrefix
  metricsRegistry,          // optional — serves GET /metrics in Prometheus format
  metricsPath: '/metrics',  // default
});

await server.start();

// Address after start (useful when port: 0 for dynamic binding)
const addr = server.getAddress();  // { address: '0.0.0.0', port: 8080 } | null

await server.stop();
```

HTTP protocol: `POST {pathPrefix}/{resourceId}{remainder}` with a JSON body.
Returns `200` on success, `421 Misdirected Request` when the router says the
resource is not local, `404` for unknown paths, `400` for malformed JSON.

### TLS variant — HttpsForwardingServer

`HttpsForwardingServer` has an identical wire protocol but wraps the listener
in `https.createServer`. Pass `tlsOptions` (Node.js `ServerOptions`) with
`key` and `cert`:

```ts
import { HttpsForwardingServer } from 'distributed-core';
import * as fs from 'fs';

const tlsServer = new HttpsForwardingServer(router, handler, {
  port: 8443,
  pathPrefix: '/forward',
  tlsOptions: {
    key: fs.readFileSync('./certs/server.key'),
    cert: fs.readFileSync('./certs/server.cert'),
    ca: fs.readFileSync('./certs/ca.cert'),   // optional
  },
});

await tlsServer.start();
await tlsServer.stop();
```

Wire `HttpsForwardingTransport` on the client side (instead of
`HttpForwardingTransport`) when the server uses TLS.

---

## ResourceRouterFactory — pre-configured router shortcuts

`ResourceRouterFactory` assembles a `ResourceRouter` + `EntityRegistry` from
a single static call. Use it instead of wiring the registry manually:

```ts
import { ResourceRouterFactory } from 'distributed-core';

// In-memory registry — no persistence (testing, ephemeral resources)
const router = ResourceRouterFactory.createInMemory(nodeId, cluster);

// WAL-backed registry — ownership survives restarts
const router = ResourceRouterFactory.createWAL(nodeId, cluster, {
  filePath: './data/rooms.wal',
});

// CRDT registry — LWW concurrent claims, conflict-free convergence
const router = ResourceRouterFactory.createCRDT(nodeId, cluster);

// In-memory + LeastLoaded placement pre-wired
const router = ResourceRouterFactory.createLeastLoaded(nodeId, cluster);
```

All methods return a `ResourceRouter` ready for `router.start()`. Pass an
optional `ResourceRouterConfig` as the last argument to any factory method
to override placement strategy or metrics.

---

## Lifecycle checklist

- Call `router.start()` before any claim/route/release.
- Call `reclaim.start()` after `router.start()`.
- Call `reclaim.stop()` then `router.stop()` on graceful shutdown (order matters).
- Do **not** skip `router.stop()` — it removes member-left listeners and
  prevents orphaned timers.

---

## See also

- `src/routing/PlacementStrategy.ts` — LocalPlacement, HashPlacement, LeastLoadedPlacement
- `src/routing/ZoneSpreadPlacement.ts` — zone-aware replica placement
- `src/routing/ResourceRouter.ts` — full event reference
- `src/routing/AutoReclaimPolicy.ts` — reclaim config and events
- `src/routing/ForwardingRouter.ts` — transparent cross-node forwarding
- `docs/patterns/leader-election.md` — when you need a single elected owner
  rather than placement-based ownership
