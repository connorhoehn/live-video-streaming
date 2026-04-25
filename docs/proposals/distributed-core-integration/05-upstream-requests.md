# 5. Upstream Requests to `distributed-core`

This chapter lists every gap we found in `distributed-core` while
designing the integration. Each is categorized:

- **Blocker** — integration phase 2+ cannot ship safely without it.
- **Strong** — landing it materially improves the integration.
- **Nice** — quality-of-life; we work around it otherwise.

Each request is written as a file-this-ticket brief: problem, proposed
solution, acceptance criteria, and whether we can upstream a PR or
need the core team to drive.

---

## 5.1 Fencing tokens for locks and leader election — **Blocker**

**File this against:** `src/cluster/locks/`,
`src/cluster/locks/ClusterLeaderElection.ts`

### Problem
During a network partition, `QuorumDistributedLock` can be granted by
a majority on each side simultaneously (the library's
`docs/CLUSTER-READINESS-PLAN.md` flags this explicitly). The same is
true for `ClusterLeaderElection`, which wraps `DistributedLock`. Our
channel ownership integration (phase 2) relies on a claim being
*unique* cluster-wide — otherwise two pods can both accept WHIP writes
and produce diverging recordings.

### Proposed solution
Every successful `acquire()` returns a **fencing token**: a
monotonically-increasing integer, per lock ID, stored in the
`EntityRegistry` entry. Any write guarded by the lock includes its
token. A central "guarded operation" endpoint rejects writes whose
token is lower than the most-recently-seen token. This is the
Chubby / Martin Kleppmann canonical pattern.

For `ClusterLeaderElection`, every leader-only operation carries the
current `leaseEpoch`. A deposed leader cannot race with a new leader.

### Acceptance
- `lock.acquire()` returns `{ handle, token: bigint }`.
- Example in `examples/` shows a partition scenario where both
  "leaders" attempt to write; the older-token write is rejected.
- Documented upper bound on token growth (monotonic from 0; 63-bit
  is plenty).

### Who drives
Core team — this is a substantive API change that touches lock
semantics and the registry shape. We can contribute tests and the
partition-scenario example.

---

## 5.2 Automatic rebalancing on node join — **Strong**

**File this against:** `src/routing/ResourceRouter.ts`,
`src/routing/PlacementStrategy.ts`

### Problem
When a new pod joins, `HashPlacement` happily steers *new* claims
toward it, but existing resources stay on their current owners forever
(or until their owners die). For a live-streaming SFU this is a real
problem: scale up from 3 to 6 pods during a traffic surge, and the
three new pods remain idle while the old three remain saturated.

### Proposed solution
An opt-in `RebalancePolicy` (parallel to `AutoReclaimPolicy`):

```ts
new RebalancePolicy(router, {
  strategy: new HashPlacement(),
  onMemberJoin: true,
  targetLoadDelta: 0.2,   // rebalance if any node > 20% over mean
  jitterMs: 2000,
  maxTransfersPerSecond: 5,
});
```

On a `member-joined` event, the policy runs the placement strategy
over all existing resources and issues `router.transfer()` for those
whose ideal owner changed. The operation is throttled and jittered to
avoid a thundering-herd transfer storm.

### Acceptance
- New test: cluster grows from 3 → 6 pods; within 60s the resource
  distribution stabilizes within ±20% of mean.
- `transfer()` handles in-flight writes — i.e. a caller mid-write sees
  a graceful 307 to the new owner, not a dropped request.

### Who drives
Ideal joint effort. The policy shape is our proposal; the core team
knows the router internals best. We can prototype.

---

## 5.3 `EntityRegistryFactory.createCRDT()` tombstone TTL — **Strong**

**File this against:** `src/cluster/entity/CrdtEntityRegistry.ts`

### Problem
The CRDT registry's tombstone map (`tombstones: Map<string, CrdtEntry>`)
grows without bound. Every deleted entity leaves a permanent residue so
later stale CREATE messages don't resurrect it. For a long-lived SFU
cluster with thousands of channel create/delete cycles per week, the
tombstone map becomes the dominant memory consumer.

### Proposed solution
Per-tombstone TTL, configurable per-registry:

```ts
EntityRegistryFactory.createCRDT('node-A', {
  tombstoneTTLMs: 24 * 60 * 60 * 1000,
});
```

A tombstone is evicted after its TTL expires. Well-behaved clusters
(heartbeat < TTL) never resurrect entities because every node has
already seen the delete. Misbehaving clusters (node offline longer
than TTL) *can* resurrect entities — that's the explicit tradeoff.

### Acceptance
- Benchmark: 10,000 create/delete cycles over 1 hour with
  `tombstoneTTLMs = 5 minutes` produces bounded memory.
- Documented upper bound on resurrection window.

### Who drives
We can PR this. The algorithm is straightforward; the hard part is
the documentation of the partition-safety tradeoff.

---

## 5.4 A `RedisPubSubManager` implementation — **Strong**

**File this against:** new file `src/gateway/pubsub/RedisPubSubManager.ts`
or a companion `@distributed-core/redis` package.

### Problem
The library today ships `InMemoryPubSubManager` and
`SignedPubSubManager` (a decorator) but no concrete production-ready
transport. Every integrator writes a Redis-PUBSUB adapter from scratch
with the same bugs: missed dedup, crashed reconnect, sub vs pub
connection confusion.

### Proposed solution
First-class `RedisPubSubManager` implementation built on
`ioredis` or `node-redis`. Handles:

- Separate pub/sub connections (Redis protocol requires it).
- Automatic reconnect with exponential backoff.
- Message-ID-based dedup in a short-window `Set` (already the
  in-memory manager's approach).
- Graceful shutdown with drain.

### Acceptance
- Works with Redis 5+ and Redis 7+.
- Survives an `npm test` scenario where Redis is killed and
  reconnected.
- Example in `examples/cluster-redis/` showing the minimal wiring.

### Who drives
We can PR this. We're going to build it anyway for phase 0 — if it's
well-factored we can donate it upstream.

---

## 5.5 A facade for 5-object boilerplate — **Nice**

**File this against:** new `src/Cluster.ts` top-level export.

### Problem
The minimal wiring is:

```ts
const registry = EntityRegistryFactory.createMemory('node-A');
await registry.start();
const sync = new EntityRegistrySyncAdapter(registry, pubsub, 'node-A', ...);
await sync.start();
const router = new ResourceRouter('node-A', registry, cluster);
await router.start();
const lock = new DistributedLock(registry, 'node-A');
const election = new ClusterLeaderElection('group-1', 'node-A', lock, router);
await election.start();
```

Five objects, five `start()` calls, two different ways of passing
`nodeId`. The README itself apologizes for it.

### Proposed solution

```ts
const cluster = await Cluster.create({
  nodeId: 'node-A',
  transport: { type: 'redis', url: process.env.REDIS_URL },
  registry: { type: 'memory' },
  placement: new HashPlacement(),
  failureDetection: { heartbeatMs: 1000, deadMs: 6000 },
});

await cluster.router.claim(...);
await cluster.election('group-1').start();
```

The facade owns start/stop ordering. Advanced users continue to use
the low-level constructors.

### Acceptance
- `examples/cluster-collab/run.ts` can be rewritten in ~30 lines.
- The facade does not hide behaviour — composition is still visible
  via `cluster.router`, `cluster.registry`, etc.

### Who drives
Core team direction (API shape, export list). We can PR.

---

## 5.6 Streaming `EventBus.replay()` — **Nice** (we may not adopt EventBus yet)

**File this against:** `src/messaging/EventBus.ts`

### Problem
The library's own audit docs flag that `EventBus.replay()` loads the
full WAL into memory. For any non-trivial replay window this is
unacceptable. We're unlikely to adopt `EventBus` until this is fixed.

### Proposed solution
Return an `AsyncIterable<BusEvent>` from `replay()`. Consumers iterate
without materializing the full log.

### Acceptance
- `for await (const evt of bus.replay(fromVersion)) { ... }`.
- Memory usage bounded to a single event object.

### Who drives
Core team. Small API change, big robustness win.

---

## 5.7 ESM build — **Nice**

**File this against:** `package.json`, `tsconfig.json`

### Problem
`distributed-core` publishes CommonJS only (main entry
`dist/index.js`, `tsconfig` with `"module": "commonjs"`).
Our project has `"type": "commonjs"` today so this is not a
blocker — but we're moving toward a Node 22+ ESM world, and our
newest tooling (Vitest, etc.) expects dual-format packages.

### Proposed solution
Dual-build pipeline (`tsup` or `unbuild`) producing both CJS and ESM,
wired via `package.json` conditional exports:

```json
{
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.mjs",
      "default": "./dist/index.js"
    }
  }
}
```

### Acceptance
- `import { ... } from 'distributed-core'` works in an ESM
  consumer without a tsconfig workaround.
- Both builds pass the existing test suite.

### Who drives
We can PR. Straightforward tooling change.

---

## 5.8 Benchmarks for PubSub fan-out latency and CRDT merge — **Nice**

**File this against:** `benchmarks/`

### Problem
Existing benchmarks cover `router.claim()` local latency (~1µs) but
not the cluster-wide concerns that matter for sizing: how long from
`registry.proposeEntity()` on one node to visibility on a peer?
How does CRDT merge perform with 10,000 existing entries?

### Proposed solution
Two new benchmarks:

1. `benchmarks/pubsubFanout.bench.ts` — N-node in-memory PubSub,
   measure propagation P50 / P95 / P99 for M entities/sec.
2. `benchmarks/crdtMerge.bench.ts` — a CRDT registry with K entries
   receives J updates/sec, measure `applyRemoteUpdate` throughput.

### Acceptance
- CI runs both on every PR with a small default size.
- Output table goes in `docs/PERFORMANCE.md`.

### Who drives
We can PR. We need these numbers for capacity planning anyway.

---

## 5.9 Priority & sequencing

For our integration:

| # | Request | Our need | Phase gated |
|---|---|---|---|
| 5.1 | Fencing tokens | Blocker | Phase 2 safety |
| 5.4 | RedisPubSubManager | Strong (we'll write it ourselves otherwise) | Phase 0 |
| 5.2 | Auto-rebalance | Strong | Phase 3 scale-out |
| 5.3 | CRDT tombstone TTL | Strong (long-run memory) | Phase 4 |
| 5.5 | Facade | Nice | any |
| 5.7 | ESM build | Nice | any |
| 5.6 | Streaming EventBus replay | Nice (we avoid EventBus until) | — |
| 5.8 | Fan-out benchmarks | Nice | Phase 3 capacity planning |

We'd ideally send all eight as separate tickets with the blocker
(5.1) flagged first. We can PR 5.3, 5.4, 5.7, 5.8 ourselves; the
others need core-team alignment.

---

Next: [risks & alternatives](06-risks-and-alternatives.md).
