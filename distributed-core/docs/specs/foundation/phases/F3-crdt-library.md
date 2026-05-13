# Phase F3 — CRDT Type Library (Narrow Tier, Y.js-Aware)

## Goal

Ship a narrow, production-correct CRDT primitives library that **integrates with existing infrastructure** (Y.js, SnapshotManager, the cluster crdt-sync topic) rather than competing with it.

**Scope revision (post-feedback from a downstream consumer)**: The original "medium tier" was scoped before we accounted for the websocket-gateway codebase, which already integrates Y.js for documents, has a Redis+DynamoDB-backed SnapshotManager with gzip-compressed snapshots and threshold-based snapshotting, and uses a cluster crdt-sync topic with FIFO-per-sender ordering for op-based update fan-out. The library's job is much narrower than originally scoped — fill the gaps Y.js doesn't (counters, sets, simple registers/maps), provide HLC as the canonical clock, and adapt to existing transport + persistence rather than rebuilding parallel infra.

## What this library is NOT

These responsibilities live elsewhere — the library must NOT compete with them:

- **Documents, sequences, rich text, JSON CRDTs** → **Y.js** owns this domain. `Y.Array`, `Y.Map`, `Y.Text`, plus `@tiptap/y-tiptap` for rich text. Anything document-shaped goes through Y.js, not through this library. Sequence CRDTs (RGA, Logoot), tree CRDTs (Treedoc), and JSON CRDTs (Automerge-like) are explicitly out of scope, permanently.

- **Persistence** → **SnapshotManager** owns this. Redis hot-cache (24h TTL), DynamoDB cold storage, gzip-compressed Y state, threshold-based snapshotting (50 ops or 5s), idle eviction (2min). This library's snapshot adapter must conform to SnapshotManager's contract — same encode/snapshot/hydrate/evict lifecycle — not parallel persistence.

- **Op-based transport** → **the cluster `crdt-sync` topic + MessageRouter** already exist. PeerMessaging provides FIFO-per-sender via per-topic monotonic seq counters. Y.js rides on this. The library's sync adapter plugs into the same topic, doesn't build a second one.

- **Ephemeral merged state (cursors, selections, awareness)** → **y-protocols Awareness** + the existing `AwarenessCoalescer` (50ms windows). Don't ship MVRegister or ORSet for this.

- **Presence (high-churn ALIVE/DEAD-style membership)** → existing `PresenceService` uses heartbeat + TTL with optional `EntityRegistry` shadow-write. ORSet is the wrong tool for presence — tombstone churn is a footgun.

- **Room ownership** → `RebalanceManager` + `EntityRegistry` (Raft-style). Deterministic placement via strategy, not CRDT merge.

This phase has **two parallel sub-tasks (F3a, F3b)** that can run independently — see "Wave dispatch" below.

## Why medium, not small

| Concern | Small tier | Medium tier |
|---|---|---|
| Tombstone GC | none — sets grow unboundedly | TTL- or count-based pruning, with causal-context safety |
| Concurrent-write conflicts | LWW clobbers (you lose updates) | optional MVRegister preserves all values |
| Cross-AZ bandwidth | full state on every sync | delta-state for hot types |
| Restart durability | none — CRDTs lost on crash | optional `PersistentCrdtAdapter` |

Without tombstone GC, deploying ORSet to `chat` presence would leak memory in production within a weekend. The medium tier is the realistic minimum.

## Required reading

1. `docs/specs/foundation/00-system-context.md`
2. `docs/specs/foundation/01-rationale.md`
3. `src/cluster/entity/CrdtEntityRegistry.ts` — current LWW reference; F3 lives alongside it, not inside it
4. `src/messaging/EventBus.ts` and `src/gateway/pubsub/PubSubManager.ts` — sync transport for `CrdtSyncAdapter`
5. `src/cluster/raft/log/RaftWALEntry.ts` — reference for the persistent-adapter file format

## Scope (v1 — narrow tier, integration-aware)

### What ships in v1

| Type | Status | Purpose |
|---|---|---|
| `Crdt<TState, TValue>` | ✅ shipped (F3a) | Common interface |
| `DeltaCrdt<TState, TValue, TDelta>` | ✅ shipped (F3a) | Delta-state hooks (forward-compat for v2) |
| `CausalContext` | ✅ shipped (F3a) | nodeId → maxObservedSeq with dominance/concurrency relations |
| `DottedVersionVector` / `Dot` | ✅ shipped (F3a) | dot helpers for future ORSet |
| `GCounter` | ✅ shipped (F3a) | grow-only counter — `live-video` stats, page views |
| `PNCounter` | ✅ shipped (F3a) | up/down counter — `cluster-collab` shared totals |
| `GSet` | ✅ shipped (F3a) | grow-only set — audit log of seen IDs |
| `TwoPhaseSet` | ✅ shipped (F3a) | add+remove with no re-add — finalized identifier sets |
| `LWWRegister` | ✅ shipped (F3a) | last-writer-wins scalar |
| `MVRegister` | ✅ shipped (F3a) | multi-value register (preserves concurrent writes) |

### What does NOT ship in v1

These were in the original "medium tier" but are deferred or rejected:

| Component | Reason |
|---|---|
| `ORSet<T>` | Deferred — gated on a named non-presence use case. Presence is heartbeat+TTL+EntityRegistry, not ORSet (high-churn tombstone accumulation is a footgun). |
| `LWWMap<K,V>` with tombstone GC | Deferred — no current consumer named. When added, GC will be TTL-only (no causal-stable mode unless covered by CI). |
| Causal-stable tombstone GC | Rejected — "documented but untested correctness mode" is worse than no mode. If we ship it, it's covered by CI from day one; otherwise we don't pretend it exists. |
| `CrdtSyncAdapter` | **Deferred to v2 as an interface, not an implementation.** v1 expects consumers to drive sync via their own transport (websocket-gateway has `crdt-sync` topic + MessageRouter; other consumers can wire `EventBus` directly to a CRDT instance's mutation events). The library will eventually ship a `CrdtSyncTransport` interface + a default impl, but only when a real reference consumer pulls — until then, it's parallel-infra-shaped. |
| `PersistentCrdtAdapter` | **Deferred to v2 as an interface, not an implementation.** Persistence is already handled by consumer-side `SnapshotManager` (Redis hot-cache + DynamoDB cold storage in the gateway). The library will eventually ship a `CrdtPersistenceTarget` interface so consumers plug in their own storage; until then, no default file-backed impl. |
| Delta-state encodings beyond the type interface | Deferred. The type signatures are in place for forward-compat; concrete `getDeltaSince` / `applyDelta` implementations land when bandwidth becomes a measured pain point. |

### What's still needed (v1 follow-ups)

These are small additions that complete the narrow tier without duplicating existing infrastructure:

| Item | Why | LOC |
|---|---|---|
| **HLC** (Hybrid Logical Clock) | LWWRegister/LWWMap/MVRegister need a clock. The codebase has no existing HLC. Pick HLC, document, done. | ~150 |
| **Serialization versioning** | Once any CRDT state gets persisted (via SnapshotManager or anywhere), we can't freely change wire format. Type tag + format version on every encoded payload. Documented migration story for v2. | ~80 |

## Architectural shape

All CRDTs implement a small common interface:

```ts
// src/crdt/Crdt.ts
export interface Crdt<TState, TValue> {
  /** Current observable value derived from internal state. */
  value(): TValue;
  /** Internal state, suitable for transport. */
  state(): TState;
  /** Merge another node's state. Idempotent, commutative, associative. */
  merge(other: TState): void;
  /** Serialize for transport. */
  encode(): string;
  /** Compare for tests. */
  equals(otherState: TState): boolean;
}
```

Each implementation:
- Constructor takes `nodeId` (for types that need causality)
- Typed local mutation methods
- Static `decode(s: string): TState` factory
- Optional `setGcPolicy(policy)` for ORSet/LWWMap

### Causal context + dotted version vectors

```ts
// src/crdt/CausalContext.ts
/**
 * Causal history: a map from nodeId → highest sequence number observed
 * from that node. Used to determine whether one CRDT update happened-
 * before another, or whether they're concurrent.
 *
 * Forms the basis for safe tombstone GC and MVRegister conflict detection.
 */
export class CausalContext {
  private readonly seen = new Map<string, number>();
  observe(nodeId: string, seq: number): void;
  has(nodeId: string, seq: number): boolean;
  dominates(other: CausalContext): boolean;
  concurrent(other: CausalContext): boolean;
  merge(other: CausalContext): void;
  // ...
}

// src/crdt/DottedVersionVector.ts
/**
 * Sparse causal history — `(nodeId, seq)` dots. More compact than
 * CausalContext for ORSet element tags. Each ORSet element carries a
 * dot that uniquely identifies the (add) operation that produced it.
 */
export class Dot {
  constructor(public readonly nodeId: string, public readonly seq: number) {}
  equals(other: Dot): boolean;
  toString(): string;
}
```

### ORSet with tombstone GC

```ts
// src/crdt/ORSet.ts
export interface ORSetGcPolicy {
  /** Drop tombstones older than this (wall-clock ms). */
  tombstoneTtlMs?: number;
  /**
   * Drop the oldest tombstones when the count exceeds this. -1 disables.
   * Use this OR ttlMs OR both.
   */
  maxTombstones?: number;
}

export class ORSet<T> implements Crdt<ORSetState<T>, Set<T>>, DeltaCrdt<...> {
  constructor(nodeId: string, gcPolicy?: ORSetGcPolicy) {}
  add(value: T): void;
  remove(value: T): void;
  has(value: T): boolean;
  value(): Set<T>;
  merge(other: ORSetState<T>): void;
  /**
   * Run GC: drop tombstones whose causal history is dominated by all
   * known peers (causally stable) AND match the configured TTL/count
   * policy. Safe to call any time; it's pure pruning.
   */
  gc(): { tombstonesEvicted: number };
  // ...
}
```

GC correctness: only evict a tombstone when:
1. It's older than `tombstoneTtlMs` AND every peer's causal context dominates the tombstone's dot — this means no peer can re-add the element with a stale operation.
2. OR (cheaper, less safe) `maxTombstones` exceeded — drop oldest. Document the resurrection-window risk.

### LWWMap with tombstone GC

Same pattern: per-key tombstones, GC when causally stable + TTL elapsed.

### CrdtSyncAdapter

Wraps any `Crdt` instance and broadcasts state on local mutation; merges incoming states from peers.

```ts
// src/crdt/CrdtSyncAdapter.ts
export interface CrdtSyncAdapterOptions {
  topic: string;
  /** Time between proactive sync rounds (anti-entropy). Default 5s. */
  syncIntervalMs?: number;
  /**
   * Sync mode. 'full' broadcasts complete state. 'delta' broadcasts only
   * deltas since last sync. 'auto' uses delta if the CRDT supports it,
   * else full. Default 'auto'.
   */
  syncMode?: 'full' | 'delta' | 'auto';
}

export class CrdtSyncAdapter<TCrdt extends Crdt<any, any>> {
  constructor(
    nodeId: string,
    crdt: TCrdt,
    pubsub: PubSubManager,
    options: CrdtSyncAdapterOptions,
  );
  async start(): Promise<void>;
  async stop(): Promise<void>;
  broadcast(): Promise<void>;
}
```

### PersistentCrdtAdapter

Wraps any `Crdt` for durable storage. State persists to disk on every mutation (or batched); restored on restart.

```ts
// src/crdt/PersistentCrdtAdapter.ts
export interface PersistentCrdtAdapterOptions {
  filePath: string;
  /** Flush mode. 'sync' flushes on every mutation. 'batch' flushes every Nms. Default 'batch:1000'. */
  flushMode?: 'sync' | { batch: number };
}

export class PersistentCrdtAdapter<TCrdt extends Crdt<any, any>> {
  constructor(crdt: TCrdt, options: PersistentCrdtAdapterOptions);
  async load(): Promise<void>;     // restore on startup
  async flush(): Promise<void>;    // explicit save
  async close(): Promise<void>;    // flush + cleanup
}
```

## Files

### F3a — Foundation + simple types (Wave B, agent 1)

**New**:
- `src/crdt/Crdt.ts` (interface)
- `src/crdt/DeltaCrdt.ts` (delta interface)
- `src/crdt/CausalContext.ts`
- `src/crdt/DottedVersionVector.ts` (the `Dot` class + helpers)
- `src/crdt/GCounter.ts`
- `src/crdt/PNCounter.ts`
- `src/crdt/GSet.ts`
- `src/crdt/TwoPhaseSet.ts`
- `src/crdt/LWWRegister.ts`
- `src/crdt/MVRegister.ts`
- `src/crdt/index.ts` (exports F3a's types — F3b appends)

**Tests**:
- `test/unit/crdt/CausalContext.test.ts`
- `test/unit/crdt/GCounter.test.ts`, `PNCounter.test.ts`, `GSet.test.ts`, `TwoPhaseSet.test.ts`, `LWWRegister.test.ts`, `MVRegister.test.ts`

### F3b — Sets/maps with GC + sync + persistence (Wave B, agent 2)

**New**:
- `src/crdt/ORSet.ts` (uses Dot from F3a — depends on F3a's foundation)
- `src/crdt/LWWMap.ts`
- `src/crdt/CrdtSyncAdapter.ts`
- `src/crdt/PersistentCrdtAdapter.ts`

**Tests**:
- `test/unit/crdt/ORSet.test.ts` (incl. tombstone GC)
- `test/unit/crdt/LWWMap.test.ts` (incl. tombstone GC)
- `test/integration/crdt/CrdtSyncAdapter.integration.test.ts`
- `test/integration/crdt/PersistentCrdtAdapter.integration.test.ts`

**Update** (coordinate with F3a — both append to same file):
- `src/crdt/index.ts` — append F3b exports
- `src/index.ts` — append CRDT re-exports

## Property tests (CRITICAL)

Every CRDT type must verify the three CRDT laws over 1000 random sequences:

```ts
it('merge is idempotent', () => {
  for (const s of randomStates(1000)) {
    expect(merge(s, s)).toEqual(s);
  }
});

it('merge is commutative', () => {
  for (const [s1, s2] of randomStatePairs(1000)) {
    expect(merge(s1, s2)).toEqual(merge(s2, s1));
  }
});

it('merge is associative', () => {
  for (const [s1, s2, s3] of randomStateTriples(1000)) {
    expect(merge(merge(s1, s2), s3)).toEqual(merge(s1, merge(s2, s3)));
  }
});
```

Use a hand-rolled PRNG with a fixed seed for reproducibility.

ORSet additional properties:
- `gc()` is safe under partition: if a peer is offline and its CausalContext is unknown, NO tombstone bound for it can be evicted (no surprise resurrection on rejoin).
- `gc()` is monotonic: running it twice in a row makes no progress the second time.

## Behavior changes

**None for existing apps.** F3 is purely additive — a new module that nothing else in the library depends on yet. Apps adopt it incrementally.

## Test plan

### F3a unit tests (per type)
1. Local mutation tests — basic correctness
2. Property-based merge tests (idempotent, commutative, associative)
3. Encode/decode round-trip
4. CausalContext: dominance + concurrency relations correctness

### F3b unit tests
- ORSet/LWWMap: same property tests + tombstone GC correctness:
  - GC drops only causally-stable tombstones
  - GC respects TTL
  - GC respects maxTombstones (when configured)
  - GC under partition: tombstones for unknown peers never evicted
- CrdtSyncAdapter delta path: correct application across two nodes
- PersistentCrdtAdapter: load() round-trips state, partial-write recovery on simulated crash

### F3b integration tests

`CrdtSyncAdapter.integration.test.ts`:
- 3-node cluster, each with PNCounter wrapped in CrdtSyncAdapter
- Concurrent random mutations on all nodes
- After sync interval × 2, all converge
- Network-partition variant: partition, mutate on both halves, heal — converge
- Delta-mode bandwidth test: verify N mutations produce <N×fullState bytes on the wire

`PersistentCrdtAdapter.integration.test.ts`:
- Wrap an ORSet in PersistentCrdtAdapter
- Mutate, kill the process (simulated)
- Restart, load() — state matches pre-crash
- Crash mid-flush — verify partial-write doesn't corrupt the file (CRC-checked)

## Acceptance

- [ ] All unit tests pass with zero flakes (run each test 100× in CI)
- [ ] Property tests pass for every type (idempotent, commutative, associative over 1000 random sequences)
- [ ] ORSet GC correctness tests pass (causal-stability, TTL, no surprise resurrection)
- [ ] Integration tests pass (sync convergence + partition heal + persistence restart)
- [ ] `npx tsc --noEmit` clean — no `any` leaks
- [ ] All existing tests still pass (F3 is additive)
- [ ] Module exported from `src/index.ts`

## Out of scope (deferred to a future v2)

- Sequence CRDTs (RGA, Logoot, Treedoc) — collaborative editing
- JSON CRDT (Automerge-like) — full document with concurrent edit support
- Op-based CRDTs (require causal-order delivery — different transport model)
- CRDT registry hub (managing many instances under one umbrella)
- Migration of `chat` to use ORSet — separate PR; F3 ships the type only

## Wave dispatch

F3 splits into two parallel agents:

### F3a brief (Wave B, agent 1)
- Implement: CausalContext, DottedVersionVector, GCounter, PNCounter, GSet, TwoPhaseSet, LWWRegister, MVRegister
- Tests: per-type unit + property tests + CausalContext dominance/concurrency tests
- DO NOT touch: ORSet, LWWMap, CrdtSyncAdapter, PersistentCrdtAdapter
- Coordinate: write to `src/crdt/index.ts` exporting only your types; F3b appends

### F3b brief (Wave B, agent 2)
- Implement: ORSet (with tombstone GC), LWWMap (with tombstone GC), CrdtSyncAdapter, PersistentCrdtAdapter
- Tests: ORSet/LWWMap unit + GC correctness; sync + persistence integration
- DO NOT touch: F3a's files
- Imports allowed from F3a via `src/crdt/index.ts`
- Coordinate: append to `src/crdt/index.ts` and `src/index.ts`

The two agents work on disjoint files except `src/crdt/index.ts` and `src/index.ts`. Easy merge — both diffs to those files are additions.

## Dispatch context (F3a)

```
Implement Phase F3a (foundation + simple CRDTs) from
docs/specs/foundation/phases/F3-crdt-library.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F3-crdt-library.md (your brief)

Your scope: CausalContext, DottedVersionVector (Dot class), GCounter,
PNCounter, GSet, TwoPhaseSet, LWWRegister, MVRegister.

A parallel agent (F3b) is implementing ORSet, LWWMap, CrdtSyncAdapter,
PersistentCrdtAdapter. DO NOT touch their files. Your CausalContext
and Dot types must be importable by them via src/crdt/index.ts.

Property tests are NON-NEGOTIABLE — every CRDT type verifies
idempotent/commutative/associative merge over 1000 random states.

CausalContext correctness is critical — F3b's tombstone GC depends on
your dominance/concurrency relations being right.

Don't expand scope.
```

## Dispatch context (F3b)

```
Implement Phase F3b (sets/maps with GC + sync + persistence) from
docs/specs/foundation/phases/F3-crdt-library.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F3-crdt-library.md (your brief)

Your scope: ORSet (with tombstone GC), LWWMap (with tombstone GC),
CrdtSyncAdapter, PersistentCrdtAdapter.

A parallel agent (F3a) is implementing the foundation: CausalContext,
DottedVersionVector (Dot), and the simple types. DO NOT touch their
files. Import their types via src/crdt/index.ts.

Tombstone GC correctness is critical — DO NOT evict a tombstone unless
its dot is causally dominated by every known peer's CausalContext.
Otherwise you'll see surprise resurrection after partition heal.

Property tests + GC safety tests are NON-NEGOTIABLE.

CrdtSyncAdapter delta-mode is required (saves cross-AZ bandwidth).
PersistentCrdtAdapter must use CRC-checked records like RaftWALEntry.

Don't expand scope.
```
