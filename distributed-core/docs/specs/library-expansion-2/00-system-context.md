# System context — paper interface contracts (v0.9.0)

Every implementing agent codes against these contracts. If you believe one is wrong, surface it back; don't change it silently.

## What's already there (v0.8.0 baseline)

You're extending or composing with these existing primitives:

- **`Partition<K>`, `PartitionMap<K>`, `InMemoryPartitionMap`** (`src/cluster/partition/`) — A1
- **`ConsistencyLevel`, `ConsistencyAware`, `UnsupportedConsistencyError`** (`src/cluster/consistency/`) — A4
- **`KVStore<K,V>`, `MemoryKVStore`, `ScanOptions`** (`src/persistence/kv/`) — A2
- **`RangePartitioner`** (`src/routing/RangePartitioner.ts`) — A3
- **`RequestCoordinator`, `FanOut`, `CoordinateOptions`** (`src/cluster/coordinator/`) — B1
- **`QuorumProtocol`, `quorumFanOut`, `ReplicaOp`, `ResponseAggregator`** (`src/cluster/quorum/`) — B2
- **`ChangeFeed<K,V>`, `Mutation<K,V>`, `Cursor`, `InMemoryChangeFeed`** (`src/cluster/changefeed/`) — B3
- **`MerkleSyncer`, `MerkleTree`, `ConflictResolver`** (`src/cluster/antientropy/`) — C1
- **`CrossDCReplicator`, `InMemoryCrossDCCursorStore`** (`src/cluster/replication/`) — C3
- **`TransactionCoordinator`, `LocalSequencer`** (`src/cluster/transaction/`) — C4
- **`LeveledCompactionPolicy`, `CompactionScheduler`, `CompactionPolicy`** (`src/persistence/kv/lsm/`) — C5
- **`HintedHandoffQueue`** (`src/messaging/handoff/`) — F4
- **CRDT primitives + `HybridLogicalClock`** (`src/crdt/`) — F3
- **`RaftGroup`, `MultiRaftCoordinator`, `RaftStateMachineBase`** (`src/cluster/raft/`)
- **`ZoneTopology`** (`src/cluster/topology/`)

---

## U1 — Per-key TTL primitive

**File:** `src/persistence/ttl/Expirable.ts`, `src/persistence/ttl/InMemoryTTLStore.ts`, `src/persistence/ttl/TTLSweeper.ts`

```ts
/**
 * Per-key TTL state. The TTL is stored separately from the value, so any
 * KVStore-shaped backing can compose with this. The library does NOT
 * enforce eviction; consumers wire `TTLSweeper` with their own eviction
 * callback.
 */
export interface Expirable<K> {
  /** Set TTL (absolute or relative) for a key. */
  setTTL(key: K, ttl: TTLSpec): void;

  /** Get current TTL for a key. Returns null if no TTL set. */
  getTTL(key: K): TTLState | null;

  /** Remove TTL (PERSIST equivalent in Redis). */
  clearTTL(key: K): void;

  /** Cheap check: is this key expired right now (or at `now`)? */
  isExpired(key: K, now?: number): boolean;

  /** Iterate keys whose TTL has passed `now`. Used by sweeper. */
  expiredKeys(now?: number): IterableIterator<K>;
}

export type TTLSpec =
  | { kind: 'absolute'; expiresAtMs: number }
  | { kind: 'relative'; ttlMs: number };

export interface TTLState {
  readonly expiresAtMs: number;
}

export class InMemoryTTLStore<K> implements Expirable<K> {
  constructor(opts?: { now?: () => number });
  // … standard impl
}

/**
 * Background sweeper. Walks `Expirable.expiredKeys()` on an interval and
 * calls `onExpire(key)` for each. Consumer's `onExpire` removes the key
 * from their underlying store (KVStore, queue, whatever).
 *
 * Single in-flight sweep at a time; second tick during in-flight is a no-op.
 */
export class TTLSweeper<K> {
  constructor(opts: {
    expirable: Expirable<K>;
    onExpire: (key: K) => void | Promise<void>;
    intervalMs: number;
    /** Cap per-tick work to avoid pauses on large stores. */
    batchSize?: number;
    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Force a sweep now. Returns when complete. */
  sweep(): Promise<TTLSweepResult>;
}

export interface TTLSweepResult {
  readonly keysExpired: number;
  readonly durationMs: number;
}
```

---

## U2 — RetryBackoffQueue (extends `HintedHandoffQueue`)

**File:** `src/messaging/handoff/RetryBackoffQueue.ts`

Subclass of `HintedHandoffQueue` (or composition wrapper) that adds:
- `retryCount` per-hint counter
- `nextAttemptAt` per-hint timestamp
- Exponential backoff with optional jitter
- DLQ routing after `maxRetries`

```ts
export interface RetryBackoffOptions extends HintedHandoffOptions {
  /** Max retries before routing to DLQ. Default: 5. */
  maxRetries?: number;
  /** Initial backoff in ms. Default: 200. */
  initialBackoffMs?: number;
  /** Multiplier per retry. Default: 2 (exponential). */
  backoffMultiplier?: number;
  /** Cap on backoff. Default: 60_000. */
  maxBackoffMs?: number;
  /**
   * Jitter ratio (0..1). Final backoff is uniform random in
   * `[backoff * (1 - jitter), backoff * (1 + jitter)]`. Default: 0.2.
   */
  jitter?: number;
  /** DLQ destination — async handler called with hint after max retries. */
  dlqHandler?: (hint: Hint, reason: 'max-retries-exceeded') => Promise<void>;
}

export class RetryBackoffQueue extends HintedHandoffQueue {
  constructor(opts: RetryBackoffOptions);

  /** Override: drain skips hints whose nextAttemptAt is in the future. */
  // (inherited drain behavior; just augmented with the gating)

  /** Override: nack increments retryCount and reschedules with backoff. */
  // (or augmented behavior on top of nack)
}

/**
 * Hint type extension. Each Hint MAY carry these fields; pre-existing hints
 * without them treat retryCount = 0 and nextAttemptAt = 0 (immediate).
 */
export interface RetryHintMeta {
  readonly retryCount: number;
  readonly nextAttemptAt: number;
}
```

The implementation should NOT change `HintedHandoffQueue`'s public API — this is purely additive. Backwards-compat MUST be preserved (existing F4 tests stay green).

---

## U3 — `raftFanOut` adapter

**File:** `src/cluster/raft/multi/raftFanOut.ts`

```ts
/**
 * FanOut adapter for `RaftGroup` — sibling to `quorumFanOut`. Lets
 * consumers compose Raft into B1's RequestCoordinator.
 *
 * Symmetric to `quorumFanOut`: caller supplies functions that translate
 * between the coordinator's `TReq`/`TResp` types and the Raft group's
 * command/result types.
 */
export function raftFanOut<TReq, TResp>(opts: RaftFanOutOptions<TReq, TResp>): FanOut<TReq, TResp>;

export interface RaftFanOutOptions<TReq, TResp> {
  /** The Raft group to propose against. */
  group: RaftGroup<unknown, unknown>;
  /** Translate the request to a Raft command. */
  commandFromReq: (req: TReq) => unknown;
  /** Translate the apply result to a response. */
  resultFromResp: (resp: unknown) => TResp;
  /** Optional metrics. */
  metrics?: MetricsRegistry;
}
```

Implementation: returns a `FanOut<TReq, TResp>` closure that calls `group.propose(commandFromReq(req))` and converts the response.

---

## U4 — Async leader-follower replication

**File:** `src/cluster/replication/leaderFollower/LeaderFollower.ts`, `LeaderFollowerTransport.ts`, `InMemoryLeaderFollowerTransport.ts`

Simpler than Raft: single leader, async streams append-log to followers, **no quorum**, no election. Consumer's responsibility: pick a leader, handle failover externally.

```ts
/**
 * Async leader-follower replication primitive. Use when Raft is too heavy
 * (e.g., Redis-style master-replica, sub-quorum-latency reads).
 *
 * Followers can lag. The library does NOT detect leader failure; consumers
 * orchestrate failover via FailureDetector + cluster events.
 */
export class LeaderFollower<TCommand> {
  constructor(opts: LeaderFollowerOptions<TCommand>);

  /** Submit a command. Throws on follower. */
  submit(cmd: TCommand): Promise<void>;

  /** Promote this node to leader (must be follower). */
  promoteToLeader(opts: { followers: NodeId[] }): Promise<void>;

  /** Demote to follower with a new leader. */
  demoteToFollower(opts: { newLeader: NodeId }): Promise<void>;

  /** Current role. */
  readonly role: 'leader' | 'follower';

  /** Last applied sequence. */
  readonly lastAppliedSeq: number;

  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface LeaderFollowerOptions<TCommand> {
  localNodeId: NodeId;
  initialRole: 'leader' | 'follower';
  /** Followers — only consulted if role is leader. */
  followers?: NodeId[];
  /** Apply a command locally. Both leader (after submit) and followers (on receive). */
  apply: (cmd: TCommand, seq: number) => void;
  /** Replication transport. */
  transport: LeaderFollowerTransport<TCommand>;
  /** Optional snapshot/restore for follower bootstrap. */
  snapshot?: () => Promise<unknown>;
  restore?: (state: unknown) => Promise<void>;
  /** Optional metrics. */
  metrics?: MetricsRegistry;
}

/**
 * Replication transport — caller-supplied (no transport coupling in the
 * library). Reference impl: in-memory for tests.
 */
export interface LeaderFollowerTransport<TCommand> {
  /** Send a command to a specific follower. Best-effort. */
  send(target: NodeId, msg: ReplicationMessage<TCommand>): Promise<void>;
  /** Receive handler — called when a follower receives a command. */
  onReceive(handler: (msg: ReplicationMessage<TCommand>) => Promise<void>): void;
}

export type ReplicationMessage<TCommand> =
  | { type: 'append'; seq: number; cmd: TCommand }
  | { type: 'snapshot'; lastSeq: number; state: unknown }
  | { type: 'heartbeat'; seq: number };

export class InMemoryLeaderFollowerTransport<TCommand>
  implements LeaderFollowerTransport<TCommand> { … }
```

---

## U5 — Conditional write / CAS protocol

**File:** `src/cluster/conditional/ConditionalProtocol.ts`, `VersionedKVStoreCAS.ts`

```ts
/**
 * Compare-and-swap protocol — atomic check-and-set on a key against an
 * expected value or version.
 *
 * Used by:
 *   - DynamoDB-style ConditionExpression
 *   - Cassandra Lightweight Transactions
 *   - Any single-key atomic update primitive
 */
export interface ConditionalProtocol<K, V> {
  /**
   * Atomic compare-and-swap by value equality. Succeeds only if current
   * value equals `expected` (or both are absent).
   */
  cas(key: K, expected: V | undefined, next: V | undefined): Promise<CASResult<V>>;

  /**
   * Atomic compare-and-swap by version. Succeeds only if current
   * version matches `expectedVersion`.
   */
  casVersion(key: K, expectedVersion: number, next: V | undefined): Promise<CASResult<V>>;
}

export type CASResult<V> =
  | { kind: 'committed'; value: V | undefined; version: number }
  | { kind: 'aborted'; reason: 'mismatch' | 'unavailable'; current: V | undefined; currentVersion: number };

/**
 * Reference impl: serializes CAS through a simple version counter on top
 * of any KVStore. NOT cluster-distributed by itself — composes with B1
 * RequestCoordinator + Raft/Quorum for replicated CAS.
 */
export class VersionedKVStoreCAS<K, V> implements ConditionalProtocol<K, V> {
  constructor(opts: {
    store: KVStore<K, { value: V; version: number }>;
    /** Equality predicate. Default: deep structural equality via JSON canonicalization. */
    valueEquals?: (a: V, b: V) => boolean;
  });
  // …
}
```

---

## U6 — Range scan with paginated cursor

**File:** `src/persistence/kv/PaginatedKVStore.ts`

Extension to `KVStore<K,V>` — adds `scanPaged`. Existing `scan` / `scanReverse` are unchanged.

```ts
export interface PagedScanOptions<K> extends ScanOptions<K> {
  /** Resume from a previously-returned cursor. */
  cursor?: ScanCursor;
}

export interface ScanCursor {
  /** Opaque to callers; encoded by the store. */
  readonly opaque: string;
}

export interface PagedScanResult<K, V> {
  readonly entries: readonly KVEntry<K, V>[];
  /** Null when the scan has reached the end of the requested range. */
  readonly nextCursor: ScanCursor | null;
}

export interface PaginatedKVStore<K, V> extends KVStore<K, V> {
  scanPaged(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>>;
  scanPagedReverse(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>>;
}

/** MemoryKVStore implements this; library bumps the existing class. */
```

The cursor encoding is implementation-defined (string-encoded JSON of the last key + direction is fine for `MemoryKVStore`). Consumers MUST treat cursors as opaque.

---

## U7 — Tiered + time-window compaction policies

**File:** `src/persistence/kv/lsm/SizeTieredCompactionPolicy.ts`, `TimeWindowCompactionPolicy.ts`

Sibling implementations of `CompactionPolicy` (from C5). Same interface; different selection semantics.

```ts
/**
 * Size-tiered compaction. Groups segments of similar size and merges them
 * when a tier reaches `bucketHigh` files. Mirrors Cassandra's STCS.
 */
export class SizeTieredCompactionPolicy implements CompactionPolicy {
  constructor(opts?: {
    /** Min files per tier before considering compaction. Default: 4. */
    bucketLow?: number;
    /** Max files per tier before forcing compaction. Default: 32. */
    bucketHigh?: number;
    /** Tolerance ratio for "similar size". Default: 0.5 (within 50%). */
    similarSizeTolerance?: number;
  });
  plan(state: CompactionState): readonly CompactionTask[];
}

/**
 * Time-window compaction. Groups segments by creation time into windows;
 * compacts within each window. Mirrors Cassandra's TWCS — designed for
 * time-series workloads where each bucket has a natural retention.
 */
export class TimeWindowCompactionPolicy implements CompactionPolicy {
  constructor(opts: {
    /** Window size in ms. */
    windowMs: number;
    /** Compaction strategy within a window (default: leveled). */
    withinWindowPolicy?: CompactionPolicy;
  });
  plan(state: CompactionState): readonly CompactionTask[];
}
```

---

## U8 — Zone-aware consistency levels

**File:** `src/cluster/consistency/ZoneAwareConsistency.ts`, plus extension to `ConsistencyLevel` enum.

```ts
/**
 * Extended consistency level with zone-aware variants.
 *
 *   LOCAL_QUORUM  — majority of replicas within the LOCAL zone respond
 *   EACH_QUORUM   — majority of replicas within EACH zone respond
 */
export type ConsistencyLevel =
  | 'ONE'
  | 'QUORUM'
  | 'ALL'
  | 'LINEAR'
  | 'LOCAL_QUORUM'
  | 'EACH_QUORUM';

/**
 * Compute the required ack count and the target replica set for a
 * zone-aware consistency level. Composes with B2 QuorumProtocol; B2's
 * existing `requiredAcks` widens to delegate to this when level is
 * `LOCAL_QUORUM` or `EACH_QUORUM`.
 */
export interface ZoneAwareThresholdInput {
  partition: Partition<unknown>;
  zoneTopology: ZoneTopology;
  localZone: string;
  level: ConsistencyLevel;
}

export interface ZoneAwareThreshold {
  /** Replicas the protocol should fan out to (may be a subset of partition replicas). */
  readonly targets: readonly NodeId[];
  /** Total acks required. */
  readonly requiredAcks: number;
  /** For EACH_QUORUM, per-zone breakdown. */
  readonly perZoneAcks?: ReadonlyMap<string, number>;
}

export function computeZoneAwareThreshold(input: ZoneAwareThresholdInput): ZoneAwareThreshold;
```

`QuorumProtocol`'s implementation extends to consume this when the level is zone-aware. Existing `ONE`/`QUORUM`/`ALL` paths are unchanged.

---

## U12 — Schema registry

**File:** `src/messaging/schema/SchemaRegistry.ts`, `InMemorySchemaRegistry.ts`, `JsonSchemaValidator.ts`

General-purpose; **not** EventBridge-coupled. Any consumer (event bus, RPC payloads, queue messages, KV values) can use it.

```ts
/**
 * Versioned schema registry. Stores schemas under a namespaced name + version
 * triple; validates payloads against a registered handle.
 *
 * The library does NOT impose a schema language. The reference validator
 * uses JSON Schema; consumers can plug Avro / Protobuf / structural-typed
 * validators by implementing `SchemaValidator`.
 */
export interface SchemaRegistry {
  /** Register a schema. Returns a stable handle. */
  register(name: SchemaName, schema: Schema, opts?: RegisterOptions): SchemaHandle;

  /** Look up a schema by handle. */
  get(handle: SchemaHandle): RegisteredSchema | null;

  /** Look up all versions of a name, newest first. */
  versions(name: SchemaName): readonly RegisteredSchema[];

  /** Validate a payload against a handle. */
  validate(handle: SchemaHandle, payload: unknown): ValidationResult;

  /**
   * Register a new version of an existing name. Backward-compat checks are
   * the validator's responsibility (passes through `compatMode`).
   */
  evolve(name: SchemaName, schema: Schema, opts?: EvolveOptions): SchemaHandle;
}

export type SchemaName = string;
export type Schema = unknown; // validator-defined shape
export interface SchemaHandle {
  readonly name: SchemaName;
  readonly version: SchemaVersion;
}
export type SchemaVersion = number;

export interface RegisteredSchema {
  readonly handle: SchemaHandle;
  readonly schema: Schema;
  readonly registeredAtMs: number;
}

export interface RegisterOptions {
  /** Pin to an explicit version; default: auto-increment. */
  version?: SchemaVersion;
}

export interface EvolveOptions {
  /** Compat mode the validator should enforce. Validator-defined. */
  compatMode?: 'none' | 'backward' | 'forward' | 'full';
}

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: readonly ValidationError[] };

export interface ValidationError {
  readonly path: string;
  readonly message: string;
}

/**
 * Pluggable validator. Library ships JsonSchemaValidator as reference.
 */
export interface SchemaValidator {
  validate(schema: Schema, payload: unknown): ValidationResult;
  /**
   * Optional compat-check: does `next` evolve from `prev` under the
   * given mode? Default impl: returns `{ ok: true }` for `'none'`,
   * `{ ok: false }` otherwise.
   */
  checkCompat?(prev: Schema, next: Schema, mode: EvolveOptions['compatMode']): ValidationResult;
}

export class InMemorySchemaRegistry implements SchemaRegistry {
  constructor(opts?: { validator?: SchemaValidator });
  // …
}

/** JSON Schema reference validator. Uses ajv if available; else minimal. */
export class JsonSchemaValidator implements SchemaValidator { … }
```

---

## U13 — Causal-stable tombstone GC (with PBT suite + day-1 CI)

**File:** `src/crdt/tombstoneGC/CausalStableGC.ts`, `StableFrontierTracker.ts`

Extends the existing CRDT primitives in `src/crdt/`. The mode was deferred from F3 with the rule "documented but untested correctness mode is worse than no mode" — this rollout commits to **comprehensive property-based testing + day-1 CI**.

```ts
/**
 * Causal-stable tombstone garbage collection. A tombstone is "stable" once
 * every replica's HLC has advanced past its causal time — at that point the
 * tombstone can no longer be needed for conflict resolution and can be
 * safely removed.
 *
 * The library provides:
 *   - StableFrontierTracker: aggregates per-replica HLC frontiers via
 *     gossip/cluster state, computes the global stable-below threshold.
 *   - CausalStableGC: the GC worker that sweeps a tombstoned CRDT and
 *     removes entries below the threshold.
 *
 * Consumers wire:
 *   - Per-replica frontier reporting (HLC max from their own writes)
 *   - The CRDT instance to GC
 *   - Optional metrics
 */
export class StableFrontierTracker {
  constructor(opts: {
    localNodeId: NodeId;
    /** Cluster member ids. Updated when membership changes. */
    members: () => readonly NodeId[];
    /** Fetch a peer's current HLC frontier. */
    fetchPeerFrontier: (peer: NodeId) => Promise<HLCTimestamp | null>;
    /** Local HLC frontier. */
    localFrontier: () => HLCTimestamp;
    /** Aggregate cadence. */
    intervalMs: number;
  });

  /**
   * Current globally-stable HLC frontier. Tombstones with causal time
   * `<= stableBelow` are safe to GC.
   */
  stableBelow(): HLCTimestamp | null;

  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * GC worker for a tombstoned CRDT. The CRDT exposes its tombstones via a
 * `Tombstoned<K>` adapter; the GC walks them and removes any whose causal
 * time is at or below the tracker's stableBelow.
 */
export class CausalStableGC<K> {
  constructor(opts: {
    target: Tombstoned<K>;
    tracker: StableFrontierTracker;
    /** Sweep cadence. */
    intervalMs: number;
    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });

  start(): Promise<void>;
  stop(): Promise<void>;
  sweep(): Promise<GCResult>;
}

export interface Tombstoned<K> {
  /** Iterate all tombstones with their causal time. */
  tombstones(): IterableIterator<{ key: K; causalTime: HLCTimestamp }>;
  /** Remove a tombstone. The CRDT MUST be safe to remove. */
  removeTombstone(key: K): void;
}

export interface GCResult {
  readonly tombstonesScanned: number;
  readonly tombstonesRemoved: number;
  readonly stableBelow: HLCTimestamp | null;
}
```

### Required testing for U13

Beyond the standard unit tests, U13 brief MUST include:

1. **Property-based tests** (`fast-check` if available, otherwise hand-rolled):
   - **Convergence under arbitrary network partitions:** replicas accept random writes + occasional partitions; after partitions heal, post-GC state matches pre-GC merge.
   - **No causally-pending tombstone is ever GC'd:** for any state, no tombstone with `causalTime > stableBelow` is removed.
   - **Idempotent GC:** running sweep twice with no new writes produces the same state.
   - **Monotone stableBelow:** the tracker's output is monotonically non-decreasing as long as all peers advance.
2. **Adversarial scenarios:**
   - A node that never reports its frontier (e.g., partitioned permanently): `stableBelow` stalls (does not regress, does not advance past that node).
   - Late-arriving frontier reports do not invalidate prior GC decisions.
3. **Day-1 CI:** the test file must be in the standard suite path so the library's CI runs it on every commit. No `.skip`, no flake budget.

---

## Cross-cutting rules (carried from v0.8.0)

1. **Interfaces are LAW.** Don't change signatures. Surface back.
2. **In-memory references only.** No filesystem, no persistent backends.
3. **No application-shaped code.** If your code references a queue / Redis / DynamoDB primitive, you've gone too far.
4. **Worktree isolation.** Verify your CWD with `pwd` before any write.
5. **Backwards compat.** Additive. No wire-format breaks. Existing tests stay green.
6. **Failure surface.** If you find an unstated dependency, surface it back; don't invent a workaround.
