# Pattern: Cluster Setup

**Primitive:** `Cluster` (facade), `Cluster.create()`, `ClusterConfig`

**When to use:** You're standing up a distributed-core node and want the
full primitive stack (PubSub, EntityRegistry, ResourceRouter, DistributedLock,
FailureDetector, AutoReclaimPolicy) wired in one call. `Cluster.create()` is
the production entry point; it absorbs the 5-object boilerplate and enforces
correct lifecycle ordering.

---

## Quick-start configs

### Dev / test (single process, in-memory)

```typescript
import { Cluster, HashPlacement } from 'distributed-core';

const cluster = await Cluster.create({
  nodeId: 'node-1',
  topic: 'my-app',
  pubsub:   { type: 'memory' },
  registry: { type: 'memory' },
  placement: new HashPlacement(),  // default: LocalPlacement
  metrics,
  logger,
});
await cluster.start();
```

### Production (TCP gossip + Redis PubSub + WAL registry)

```typescript
const cluster = await Cluster.create({
  nodeId: process.env.NODE_ID!,
  topic: 'my-app',

  // transport: cluster-internal gossip / membership / failure-detection
  transport: {
    type: 'tcp',
    port: 7000,
    announceAddress: process.env.POD_IP,  // routable address peers will dial
    seedNodes: ['10.0.0.1:7000', '10.0.0.2:7000'],
  },

  // pubsub: application-level cross-node fan-out (EntityRegistrySyncAdapter)
  pubsub: { type: 'redis', url: process.env.REDIS_URL! },

  // registry: WAL-backed for durable ownership across restarts
  registry: { type: 'wal', walPath: '/data/cluster.wal' },

  placement: new HashPlacement(),

  failureDetection: {
    heartbeatMs: 1000,    // default
    deadTimeoutMs: 6000,  // default: ~6× heartbeat → node-failed
    activeProbing: true,  // default: true in prod
  },

  autoReclaim: { jitterMs: 500 }, // default-on; pass false to disable

  metrics,
  logger,
});
await cluster.start();
```

---

## transport vs pubsub — two separate configs

| Config key | What it connects | Used for |
|---|---|---|
| `transport` | Cluster-internal gossip bus (TCP/WS/HTTP) | Membership JOIN/LEAVE, PING/PONG, failure detection heartbeats |
| `pubsub` | Application fan-out (memory or Redis) | EntityRegistrySyncAdapter ownership sync, HintedHandoffQueue, PubSubManager subscriptions |

A typical prod setup: `transport: { type: 'tcp' }` + `pubsub: { type: 'redis' }`.
Omitting `transport` defaults to in-memory (single-process, no real network). Omitting
`pubsub` is not allowed — it's required since v0.4.0.

---

## Registry type guide

| Type | Use when |
|---|---|
| `memory` | Tests, single-process demos. State is lost on restart. |
| `wal` | Production single-node or multi-node with Redis pubsub. Durable across restarts. |
| `crdt` | Multi-master, eventual-consistency ownership. No WAL needed. |
| `raft` | Strong-consistency cluster with leader election. Requires Raft quorum. |

---

## Accessing underlying primitives

```typescript
// After cluster.start():
const { router, lock, pubsub, clusterManager, failureDetector } = cluster;

// Claim a resource on this node
await router.claim('stream-xyz', { metadata: { startedAt: Date.now() } });

// Route a request to the owning node
const target = await router.route('stream-xyz');

// Acquire a distributed lock
const handle = await lock.acquire('room-abc');
try { /* ... */ } finally { await lock.release(handle); }

// Subscribe to cluster events
pubsub.subscribe('app.events', (msg) => console.log(msg));

// Observe node health
failureDetector.on('node-failed', (nodeId, reason) => {
  logger.error({ nodeId, reason }, 'peer declared dead');
});
```

---

## Leader election (lazy, per group)

```typescript
const election = cluster.getLeaderElection('write-coordinator');
await election.start();
election.on('elected', () => console.log('I am the leader'));
election.on('deposed', () => console.log('Lost leadership'));
```

Each `groupId` gets its own election instance. Multiple groups can run
concurrently (e.g. per-shard leaders + a global coordinator).

---

## Postmortem snapshot

```typescript
const snap = cluster.snapshot();
// snap.ownership  — all claimed resources + ownerNodeId
// snap.locks      — all held distributed locks
// snap.walPosition — WAL sequence number (wal registry only)
```

Useful in incident response to capture ownership state without querying
each primitive separately.

---

## Lifecycle

```typescript
await cluster.start();   // starts: registry → sync → cluster → router → lock → autoReclaim
// ... run ...
await cluster.stop();    // reverses order: autoReclaim → lock → router → cluster → sync → registry
```

`start()` and `stop()` are idempotent. Never call the underlying primitives'
`start()`/`stop()` directly when using the facade — the facade owns ordering.

---

---

## Stable node identity across restarts — loadOrCreateNodeId

When you need a node ID that survives process restarts without relying on an
external orchestrator, use `loadOrCreateNodeId`. It reads an ID from a file,
generating and atomically writing one if the file doesn't exist.

```ts
import { loadOrCreateNodeId } from 'distributed-core';

const nodeId = await loadOrCreateNodeId('/var/lib/my-app/node-id');
const cluster = await Cluster.create({ nodeId, /* ... */ });
```

The write is atomic (write-tmp → fsync → rename), so a crash mid-write
cannot leave a partial file. Concurrent callers in the same process are
coalesced — exactly one ID is generated even if called from `Promise.all`.

---

## See also

- `src/cluster/Cluster.ts` — full `ClusterConfig` type and JSDoc
- `docs/patterns/resource-routing.md` — ResourceRouter + HashPlacement + AutoReclaimPolicy
- `docs/patterns/failure-detection.md` — FailureDetector + PubSubHeartbeatSource + Bridge
- `docs/patterns/distributed-lock.md` — DistributedLock + ScopedLock patterns
- `docs/patterns/leader-election.md` — ClusterLeaderElection patterns
