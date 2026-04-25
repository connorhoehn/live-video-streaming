# Gap Report — `distributed-core`

**Audience:** maintainers and agents working on
[`distributed-core`](https://github.com/connorhoehn/distributed-core).
**Author:** an external integrator evaluating the library as the
coordination backbone for a Node.js cluster service.
**Status:** *partially absorbed upstream as of 2026-04-25.*
Items §1, §2, §4, §5 implemented + tested in-band on the
distributed-core side, awaiting publish. See per-item resolution
notes inline. The remaining four (§3, §6, §7, §8) stay open as
described.
**Repo state examined:** working tree at `2026-04-24`, branch `main`.

This document is **project-agnostic** — every gap is described in
terms of `distributed-core`'s own primitives and documented contracts.
File:line references point into the `distributed-core` source tree.
No external project context is required to act on the items below.

The integrator's working assumption is that they will adopt
`distributed-core` as a kernel — replacing ad-hoc Redis-based
coordination — provided the eight items below land or are work-around-able.

---

## 0. Reading guide

Each gap below has the same shape:

- **Severity** — *blocker* / *strong* / *nice* from an integrator's
  perspective.
- **Locus** — the source files affected.
- **Observed behavior** — what the code does today, with file:line.
- **Why this is a gap** — the property a typical integrator expects
  but does not get.
- **Proposed direction** — a sketch, not a spec. Open to redesign.
- **Acceptance criteria** — concrete, testable statements.
- **Who can carry it** — *external PR welcome* / *needs core-team
  direction*.

Three items are deep-dived (§1, §2, §3); the rest are shorter (§4–§8).

---

## 1. Fencing tokens for locks and leader election — **LANDED 2026-04-25**

> Implemented and tested upstream. CRDT fence sidecars
> (`__fence__:*`) are auto-exempt from `tombstoneTTLMs` and
> `updateLogRetentionMs` sweeps as a library invariant.



### Locus
- `src/cluster/locks/DistributedLock.ts`
- `src/cluster/locks/QuorumDistributedLock.ts`
- `src/cluster/locks/ClusterLeaderElection.ts`

### Observed behavior
- `DistributedLock.acquire()` returns a `LockHandle` containing
  `lockId`, `lockedBy`, `acquiredAt`, `ttlMs`. No monotonic version
  number is exposed
  (`src/cluster/locks/DistributedLock.ts:1-180`).
- `QuorumDistributedLock` documents in `docs/CLUSTER-READINESS-PLAN.md`
  (lines 20–26) and `docs/ARCHITECTURE.md` (lines 124–134) that
  **both sides of a network partition can hold the same lock**.
- `ClusterLeaderElection` (`src/cluster/locks/ClusterLeaderElection.ts:1-74`)
  wraps `DistributedLock` with lease renewal but inherits the same
  caveat — a deposed leader has no way to detect it has been deposed
  before issuing more writes.

### Why this is a gap
This is the canonical "stale leader" problem
(see Martin Kleppmann, *How to do distributed locking*, 2016).
A leader-elected worker that crashes-pauses-resumes (e.g. a long GC
or a stop-the-world VM migration) can wake up holding a stale lock
and continue writing as if it were still leader. Any consumer
guarded by the lock has no way to reject the stale write.

The library makes the right architectural choice — it is *not*
chasing consensus — but the absence of a fencing token means
integrators building on top cannot defend themselves either.
"Eventually consistent ownership with strict-monotonic guards" is a
common middle ground; today it is unreachable from the public API.

### Proposed direction
Augment the lock contract so every successful `acquire()` (and every
successful `extend()`) returns a **fencing token**: a
strictly-monotonically-increasing integer per `lockId`, persisted
into the underlying `EntityRegistry` entry's metadata.

```ts
interface LockHandle {
  lockId: string;
  lockedBy: string;
  acquiredAt: number;
  ttlMs: number;
  fencingToken: bigint;   // new
}
```

Integrators include the token in any side-effect they want guarded.
A central acceptance point compares against the highest seen token
per resource and rejects writes whose token is lower.

For `ClusterLeaderElection`, every leader-only emission carries the
current `leaseEpoch`. The library can offer a tiny helper:

```ts
election.guard(async (epoch) => {
  // run leader-only work; throws if deposed before completion
});
```

Internally `guard` re-reads its own lock at the end and bails if the
epoch changed.

### Acceptance criteria
- `LockHandle` type exposes `fencingToken: bigint`.
- A new test in `test/cluster/locks/` simulates a partition where
  both sides acquire; the older-token write is rejected by an
  example acceptance gate.
- README and `docs/ARCHITECTURE.md` document the contract:
  *"`fencingToken` is monotonically increasing for the life of a
  given `lockId`. Implementations may reset the counter only on
  explicit registry truncation."*
- `ClusterLeaderElection` exposes `currentEpoch()` and an optional
  `guard()` helper.

### Who can carry it
**Needs core-team direction** — touches the lock interface contract.
External contributors can land tests, examples, and the helper
afterward.

---

## 2. Automatic rebalancing on node join — **LANDED 2026-04-25**

> `RebalancePolicy` shipped with cluster-mean-relative + asymmetric
> + P95-dampened formula. Caller wires `loadFn` and
> `peerLoadProvider`. Default `thresholdAboveMean: 0.20`.



### Locus
- `src/routing/ResourceRouter.ts`
- `src/routing/PlacementStrategy.ts`
- `src/routing/AutoReclaimPolicy.ts` (parallel of the proposed feature)

### Observed behavior
- `HashPlacement` and `LeastLoadedPlacement`
  (`src/routing/PlacementStrategy.ts:24-73`) determine where a *new*
  resource is claimed.
- `ResourceRouter` (`src/routing/ResourceRouter.ts:282-290`) reacts
  to `member-left` by emitting `resource:orphaned` events that
  `AutoReclaimPolicy` (`src/routing/AutoReclaimPolicy.ts`) catches and
  re-places.
- There is **no symmetric reaction to `member-joined`.** Existing
  resources stay on their current owners forever, regardless of the
  placement strategy's verdict.

`docs/DEPLOYMENT.md:281-299` documents this:

> "There is no automatic state bootstrap for a new node joining
> mid-stream. If your application requires that a joining node knows
> the current state of all resources, implement a snapshot transfer
> mechanism at the application layer."

### Why this is a gap
The library's headline value proposition includes "placement
strategies." That value is materially diluted if the strategy only
runs on first claim.

Two integration patterns suffer:

1. **Elastic scale-out.** When operators scale the cluster from N to
   2N nodes, the new N nodes remain idle until existing resources
   are released and re-claimed.
2. **Hash-ring topology stability.** A `HashPlacement` with virtual
   ring positions implies "this resource lives where the ring says
   it does." Today a resource that was claimed before its ideal
   owner joined never migrates, breaking the implicit contract.

### Proposed direction
A new policy class symmetric to `AutoReclaimPolicy`:

```ts
import { RebalancePolicy } from 'distributed-core';

const policy = new RebalancePolicy(router, {
  strategy: new HashPlacement(),
  trigger: 'member-joined',         // or 'member-left' or 'periodic'
  evaluate: 'all-owned-here',       // or 'all-cluster' (leader-only)
  jitterMs: 2000,
  maxTransfersPerSecond: 5,
  targetLoadDelta: 0.2,             // load-aware: only rebalance if > delta
});
await policy.start();
```

Mechanics:

1. On `member-joined`, wait `jitterMs * random()`.
2. For each resource owned locally, ask `strategy.selectNode(id, ...)`
   for the ideal owner from the new candidate set.
3. If ideal != local, call `router.transfer(id, ideal)`. Throttle by
   `maxTransfersPerSecond`.
4. Optionally re-check `evaluate: 'all-cluster'` mode where a single
   leader-elected pod evaluates *all* resources and issues transfers.

Crucially, `transfer()` itself must be safe under in-flight reads —
this is mostly already true (the registry update is atomic), but
worth stating in the new policy's docs.

### Acceptance criteria
- `RebalancePolicy` exported from `src/index.ts`.
- New benchmark in `benchmarks/`: cluster grows 3 → 6 with 1,000
  pre-existing resources; within 60s the per-node resource count is
  within ±20% of the mean.
- Documentation: `docs/REBALANCING.md` covers the throttle, jitter,
  and load-delta knobs.

### Who can carry it
**External PR welcome.** The policy shape can be prototyped against
the existing public API of `ResourceRouter`. Core team review
required for the `evaluate: 'all-cluster'` mode (interactions with
leader election).

---

## 3. CRDT tombstone TTL / compaction — **strong**

### Locus
- `src/cluster/entity/CrdtEntityRegistry.ts`

### Observed behavior
- `CrdtEntityRegistry` (`src/cluster/entity/CrdtEntityRegistry.ts:35-42`)
  maintains three Maps:
  - `entries` — live entities
  - `tombstones` — deleted entities, retained indefinitely so stale
    `CREATE` messages cannot resurrect them
  - `updateLog` — append-only audit of all operations
- Tombstones have **no eviction policy**.
- `updateLog` has **no compaction**.

`docs/ARCHITECTURE.md` and inline comments
(`CrdtEntityRegistry.ts:40-41, 257-261`) explain the safety reason:
without tombstones, an old `CREATE` for an already-deleted entity
arriving from a long-disconnected node would resurrect it.

### Why this is a gap
For any cluster that experiences regular create-then-delete churn
(workers, sessions, ephemeral resources), the tombstone map becomes
the dominant memory consumer over time. There is no public API to
reclaim it.

Long-running clusters effectively have to choose between:

1. Restarting nodes periodically to clear tombstones (defeats
   durability).
2. Avoiding `CrdtEntityRegistry` and using `WAL` or `InMemory` even
   when CRDT semantics would otherwise be a fit.

Neither is a great answer.

### Proposed direction
Per-tombstone TTL, configurable on registry construction:

```ts
EntityRegistryFactory.createCRDT('node-A', {
  tombstoneTTLMs: 24 * 60 * 60 * 1000,   // default: Infinity (current behavior)
  compactionIntervalMs: 60 * 1000,
  updateLogRetentionMs: 24 * 60 * 60 * 1000,
});
```

Mechanics:

1. Each tombstone records `deletedAt: number` (it already records the
   logical clock; we add wall-clock).
2. A periodic timer (`compactionIntervalMs`) walks tombstones and
   evicts those older than `tombstoneTTLMs`.
3. `updateLog` is similarly trimmed by `updateLogRetentionMs`.
4. The library documents the **resurrection window** explicitly:
   *"Nodes offline longer than `tombstoneTTLMs` may resurrect deleted
   entities upon rejoining."* This is the explicit AP/CP tradeoff
   integrators are choosing.

### Acceptance criteria
- New benchmark `benchmarks/crdtMemoryChurn.bench.ts`: 10,000
  create/delete cycles over 1 hour with `tombstoneTTLMs = 5 minutes`
  produces O(active-set) memory, not O(total-ever-created).
- Existing CRDT correctness tests still pass with default config
  (TTL = Infinity, current behavior).
- New test for the resurrection window: a node rejoining after
  `tombstoneTTLMs` does observe a re-created entity.

### Who can carry it
**External PR welcome.** Algorithm is straightforward; the harder
part is the documentation framing — the resurrection-window contract
is now part of the public guarantee.

---

## 4. A first-class `RedisPubSubManager` — **LANDED 2026-04-25**

> First-party in the library: `transport: { type: 'redis', url }`
> on `Cluster.create()`. Handles dual connections, dedup, reconnect.



### Locus
- `src/gateway/pubsub/PubSubManager.ts` (interface)
- existing implementations: `InMemoryPubSubManager`,
  `SignedPubSubManager` (decorator)

### Observed behavior
The library ships only an in-memory PubSub and a signing decorator.
Production integrators write a Redis adapter from scratch.
Common bugs in those re-implementations:

- One Redis connection used for both `SUBSCRIBE` and `PUBLISH`
  (Redis protocol forbids this — silent breakage).
- Missed `SUBSCRIBE` reconnect after Redis flap.
- No message-id deduplication across reconnect.
- Graceful shutdown leaves dangling subscriptions.

### Proposed direction
First-party `RedisPubSubManager` in
`src/gateway/pubsub/RedisPubSubManager.ts` (or a sibling package
`@distributed-core/redis` to keep the core dependency-free).

Wraps two `redis@5+` (or `ioredis`) clients — one publisher, one
subscriber. Implements:

- Per-topic channel mapping (`dcore:topic:<name>`).
- Message-id dedup with a 60s TTL window (the in-memory manager's
  current approach).
- Reconnect handling with exponential backoff.
- Graceful drain on `stop()`.

### Acceptance criteria
- Test suite simulates Redis kill/restart; subscriptions resume.
- `examples/cluster-redis/` shows minimum wiring.
- Compatible with `redis@5` and `redis@7`.

### Who can carry it
**External PR welcome.**

---

## 5. Facade for the 5-object boilerplate — **LANDED 2026-04-25**

> `Cluster.create({...})` shipped with the proposed shape. Defaults
> as documented (failureDetection 1s/6s/active, autoReclaim 500ms,
> LocalPlacement). `transport` is required (no default — explicit
> per upstream note).



### Locus
- New top-level export: `Cluster`.
- `examples/cluster-collab/run.ts` for migration reference.

### Observed behavior
Minimum cluster setup today:

```ts
const registry = EntityRegistryFactory.createMemory('node-A');
await registry.start();
const sync = new EntityRegistrySyncAdapter(registry, pubsub, 'node-A', {...});
await sync.start();
const router = new ResourceRouter('node-A', registry, cluster);
await router.start();
const lock = new DistributedLock(registry, 'node-A');
const election = new ClusterLeaderElection('group-A', 'node-A', lock, router);
await election.start();
```

Five objects, five `start()` calls in a fragile order, the same
`nodeId` repeated four times.

### Proposed direction

```ts
const cluster = await Cluster.create({
  nodeId: 'node-A',
  transport: { type: 'redis', url: process.env.REDIS_URL },
  registry: { type: 'memory' },
  placement: new HashPlacement(),
  failureDetection: { heartbeatMs: 1000, deadMs: 6000 },
});
await cluster.router.claim('resource-1');
const election = cluster.election('group-A');
```

The facade owns start/stop ordering. Low-level primitives remain
exported and composable for power users.

### Acceptance criteria
- `examples/cluster-collab/run.ts` rewritten with the facade is
  ≤30 lines for a 3-node demo.
- The facade is a thin wiring layer — `cluster.router`,
  `cluster.registry`, `cluster.lock` give back the same objects you'd
  build manually.

### Who can carry it
**Needs core-team direction** on the API shape and what defaults
should be opinionated. External PR after that.

---

## 6. Streaming `EventBus.replay()` — **nice**

### Locus
- `src/messaging/EventBus.ts`

### Observed behavior
`EventBus.replay()` materializes the entire WAL into memory before
filtering, per `docs/audits/messaging-transport.md` finding L-2.

### Why this is a gap
For any non-trivial replay window (millions of events), this is OOM
territory. Risk-averse integrators avoid `EventBus` entirely.

### Proposed direction
Return an `AsyncIterable<BusEvent>` from `replay()`:

```ts
for await (const evt of bus.replay(fromVersion)) {
  // bounded memory
}
```

Internally, stream from disk in chunks. Compaction logic stays as-is.

### Acceptance criteria
- New test: replay of a 10 GB WAL with `--max-old-space-size=256`
  succeeds.
- Backwards compatibility: existing array-returning consumers can
  collect via `Array.fromAsync(bus.replay())`.

### Who can carry it
**External PR welcome.**

---

## 7. Dual ESM/CJS build — **nice**

### Locus
- `package.json`, `tsconfig.json`

### Observed behavior
- `tsconfig.json` line 8: `"module": "commonjs"`.
- `package.json` exports map points only at `dist/index.js` (CJS).
- ESM consumers must use dynamic import or a bundler workaround.

### Proposed direction
Dual-format build with `tsup`, `unbuild`, or a hand-rolled twin
`tsc` invocation. Conditional exports:

```json
{
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.mjs",
      "require": "./dist/index.js"
    }
  }
}
```

### Acceptance criteria
- `import { Cluster } from 'distributed-core'` works in a Node 22
  ESM project without a tsconfig override.
- Existing CJS consumers see no change.

### Who can carry it
**External PR welcome.**

---

## 8. Cluster-wide benchmarks — **nice**

### Locus
- `benchmarks/`

### Observed behavior
`benchmarks/resourceRouter.bench.ts` measures local-node operations
(~1µs claim, ~100ns route). No benchmark exists for:

- Cross-node propagation latency
  (`registry.proposeEntity` on node A → `applyRemoteUpdate` on node B).
- CRDT merge throughput at K existing entries × J updates/sec.
- PubSub fan-out latency under N nodes.

### Why this is a gap
Capacity planning requires these numbers. Today integrators must
generate them from scratch.

### Proposed direction
Two new benchmark scripts:

1. `benchmarks/pubsubFanout.bench.ts` — N-node in-memory PubSub,
   measure P50/P95/P99 propagation for M updates/sec.
2. `benchmarks/crdtMerge.bench.ts` — `applyRemoteUpdate` throughput
   with K existing entries.

Output goes to a new `docs/PERFORMANCE.md`.

### Acceptance criteria
- CI runs both with small defaults.
- README links to `docs/PERFORMANCE.md`.

### Who can carry it
**External PR welcome.**

---

## Suggested triage table

| § | Item                       | Status (2026-04-25)      | Severity | External PR? |
|---|----------------------------|--------------------------|----------|--------------|
| 1 | Fencing tokens             | **landed, awaiting pub** | —        | —            |
| 2 | Auto-rebalance             | **landed, awaiting pub** | —        | —            |
| 3 | CRDT tombstone TTL         | open                     | strong   | yes          |
| 4 | RedisPubSubManager         | **landed, awaiting pub** | —        | —            |
| 5 | Facade                     | **landed, awaiting pub** | —        | —            |
| 6 | Streaming EventBus replay  | open                     | nice     | yes          |
| 7 | Dual ESM/CJS build         | open                     | nice     | yes          |
| 8 | Cluster-wide benchmarks    | open                     | nice     | yes          |

The four landed items closed in a single upstream batch during a
cross-team round trip. Of the remaining four, **§3 (CRDT tombstone
TTL)** stays the highest-priority for any production integrator on
the CRDT registry path.

---

## Closing note for `distributed-core` agents

This document is intentionally written as a hand-off, not as a
demand. The library's primitive set, layering, and limitations
documentation are unusually clear — most of the items above are
"complete what's started" rather than "redesign." If the maintainers
disagree with the framing or priority, the gap analysis still serves
as a checklist against which to validate that the existing
documentation, tests, and contracts are mutually consistent.
