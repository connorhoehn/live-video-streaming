# System context — current primitives and the seams Phase A/B/C extends

This is the **single source of truth** for interface contracts during the library expansion rollout. Every agent codes against the contracts in this document. If an agent believes a contract is wrong, they SURFACE the disagreement back rather than changing it silently.

## Architecture map (current state, post-v0.7.0)

### Cluster + membership
- `src/cluster/ClusterManager.ts` — node membership, gossip, FailureDetector integration
- `src/cluster/topology/ZoneTopology.ts` — multi-AZ zone assignment + healthy-zone queries
- `src/identity/NodeIdentity.ts` — stable `nodeId` per node

### Replication / consensus
- `src/cluster/raft/node/RaftNode.ts` — single-group Raft (CP path)
- `src/cluster/raft/multi/MultiRaftCoordinator.ts` — N independent Raft groups per node (F2)
- `src/cluster/raft/multi/RaftGroup.ts` — typed facade `RaftGroup<TCommand, TResult>`
- `src/cluster/raft/state/IRaftStateMachine.ts` — pluggable state-machine interface (F1)
- `src/cluster/raft/state/RaftStateMachineBase.ts` — abstract base for user state machines
- `src/crdt/` — CRDT primitives (AP path; F3 narrow tier)

### Routing / placement
- `src/routing/ConsistentHashRing.ts` — hash partitioning across nodes
- `src/routing/ResourceRouter.ts` — "which node owns X" + claim/release/transfer
- `src/routing/PlacementStrategy.ts` — placement interface; Local/Hash/ZoneSpread implementations
- `src/routing/ZoneSpreadPlacement.ts` — multi-AZ replica placement

### Persistence
- `src/persistence/wal/` — write-ahead log + segment rotation
- `src/persistence/snapshot/` — snapshot store
- `src/messaging/handoff/QueueStore.ts` — pluggable queue storage interface
- `src/messaging/handoff/InMemoryQueueStore.ts` — in-memory reference impl

### Messaging / transport
- `src/messaging/EventBus.ts` — cluster-wide typed event bus over PubSubManager
- `src/messaging/handoff/HintedHandoffQueue.ts` — durable per-target queue with TTL + in-flight gates
- `src/messaging/peer/PeerMessaging.ts` — peer-addressed RPC (req/resp + fire-and-forget) with hinted-handoff fallback
- `src/transport/Transport.ts` — pluggable transport adapters (TCP/WebSocket/HTTP/InMemory)

### Observability + identity
- `src/monitoring/metrics/MetricsRegistry.ts` — Counter / Gauge / Histogram with labels; Prometheus export
- `src/identity/KeyManager.ts` — Ed25519 keys; payload signing/verifying for Raft RPCs (signed RPC path on by default in v0.7.0)

## Where the existing partitioning model is duplicated (and what A1+A4 fixes)

Today partitioning is implicit and lives in **two parallel models**:

1. **Raft groups** in `MultiRaftCoordinator` — one group per partition for CP-replicated state.
2. **ResourceRouter resources** — owner/replicas via `EntityRegistry`, no consensus.

A1 unifies these under a single `Partition<K>` type. After A1, `MultiRaftCoordinator` can declare its groups as `Partition` instances; `ResourceRouter` resources can do the same. The two models stay (they have different consistency semantics), but they share the partition concept.

---

## Paper interface contracts

The contracts below are LAW for this rollout. Every agent codes against these signatures. Downstream agents stub upstream contracts. Implementing agents fulfill them exactly.

### A1 — `Partition<K>` and partition map

**File**: `src/cluster/partition/Partition.ts`

```ts
/**
 * A partition is the unit of placement, replication, and consensus in the
 * library. It carries no data itself — it's a routing/ownership descriptor.
 *
 * Implementations exist as:
 *   - Raft-replicated partition (CP) — backed by RaftGroup
 *   - Quorum-replicated partition (AP) — backed by quorum protocol (B2)
 *   - Single-node partition — degenerate case for tests
 *
 * Partitions are immutable per snapshot of the partition map. Membership
 * changes (split, merge, reassign) produce new Partition records.
 */
export interface Partition<K = unknown> {
  /** Stable id, unique within a cluster. */
  readonly id: PartitionId;

  /**
   * Key range this partition owns. For hash partitioning this is a
   * { lo, hi } over hash space; for range partitioning this is a
   * { lo, hi } over the ordered key domain. `null` on either side means
   * unbounded.
   */
  readonly keyRange: KeyRange<K>;

  /** Node that currently owns / leads this partition. */
  readonly owner: NodeId;

  /** Replica node ids (excluding owner). */
  readonly replicas: readonly NodeId[];

  /** Replication policy; determines which protocol applies. */
  readonly replicationPolicy: ReplicationPolicy;

  /** Monotonic version of this partition record (for partition map sync). */
  readonly version: number;
}

export type PartitionId = string;
export type NodeId = string;

export interface KeyRange<K> {
  readonly lo: K | null; // null => unbounded below
  readonly hi: K | null; // null => unbounded above
}

export type ReplicationPolicy =
  | { kind: 'raft'; quorumSize: number }
  | { kind: 'quorum'; rf: number; r: number; w: number }
  | { kind: 'single' };

/**
 * Read-only snapshot of the cluster's partition map. Agents implementing
 * routing layers consume this; they do NOT mutate it directly.
 */
export interface PartitionMap<K = unknown> {
  /** All partitions in deterministic order (by keyRange.lo). */
  list(): readonly Partition<K>[];

  /** Look up the partition that owns a given key. */
  partitionForKey(key: K): Partition<K> | null;

  /** Look up by id. */
  byId(id: PartitionId): Partition<K> | null;

  /** Monotonic version of the entire map. Bumps on any partition change. */
  readonly version: number;
}
```

### A4 — `ConsistencyLevel`

**File**: `src/cluster/consistency/ConsistencyLevel.ts`

```ts
/**
 * Tunable read/write consistency, expressed at the API boundary.
 *
 *   ONE     — any one replica responds (lowest latency, weakest)
 *   QUORUM  — majority of replicas respond
 *   ALL     — every replica responds
 *   LINEAR  — linearizable read/write (Raft only; rejected by quorum protocol)
 *
 * Each consistency-aware protocol declares which levels it supports via
 * {@link ConsistencyAware.supportedLevels}. Callers that pass an unsupported
 * level get a `UnsupportedConsistencyError`.
 */
export type ConsistencyLevel = 'ONE' | 'QUORUM' | 'ALL' | 'LINEAR';

export interface ConsistencyAware {
  readonly supportedLevels: readonly ConsistencyLevel[];
}

export class UnsupportedConsistencyError extends Error {
  constructor(public readonly level: ConsistencyLevel, public readonly protocol: string) {
    super(`${protocol} does not support consistency level ${level}`);
  }
}
```

### A2 — `KVStore<K,V>`

**File**: `src/persistence/kv/KVStore.ts`

```ts
/**
 * Per-partition K/V storage interface, mirroring the QueueStore shape but
 * for keyed access with range scans.
 *
 * Library ships:
 *   - `MemoryKVStore` — in-memory reference impl backed by an ordered map.
 *
 * Library does NOT ship a filesystem default. Per the foundation
 * "Integration pattern — REQUIRED" rule: persistence backends are
 * consumer-supplied.
 *
 * Implementations MUST be safe to call without external serialization.
 * In-memory is naturally serialized by the JS event loop; persistent impls
 * are responsible for their own concurrency.
 */
export interface KVStore<K, V> {
  /** Get the value for a key, or undefined if absent. */
  get(key: K): Promise<V | undefined>;

  /** Set the value for a key. Overwrites any existing value. */
  put(key: K, value: V): Promise<void>;

  /** Delete a key. No-op if absent. */
  delete(key: K): Promise<void>;

  /**
   * Forward range scan. `lo`/`hi` may be null for unbounded; `inclusive`
   * defaults true on lo, false on hi (half-open).
   */
  scan(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>>;

  /**
   * Reverse range scan. Same bounds semantics as `scan`.
   */
  scanReverse(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>>;

  /** Total entry count. May be O(n) for some impls. */
  size(): Promise<number>;

  /** Snapshot for replication / compaction. */
  snapshot(): Promise<KVSnapshot<K, V>>;

  /** Restore from a snapshot. Replaces current contents. */
  restore(snap: KVSnapshot<K, V>): Promise<void>;

  /** Optional lifecycle hooks. Persistent impls open/close handles. */
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

export interface ScanOptions<K> {
  lo?: K | null;
  hi?: K | null;
  loInclusive?: boolean;
  hiInclusive?: boolean;
  limit?: number;
}

export interface KVEntry<K, V> {
  readonly key: K;
  readonly value: V;
}

export interface KVSnapshot<K, V> {
  readonly entries: readonly KVEntry<K, V>[];
  readonly checksum: string; // sha256 of canonical encoding
}

/** Factory matching the QueueStoreFactory pattern. */
export type KVStoreFactory<K, V> = (partitionId: PartitionId) => KVStore<K, V>;
```

### A3 — `RangePartitioner` + scan iterator

**File**: `src/routing/RangePartitioner.ts`

```ts
/**
 * Range partitioner — sibling to ConsistentHashRing. Partitions are ordered
 * by key; supports split/merge and ordered scans across partitions.
 *
 * `K` must be totally ordered. Library ships a `RangePartitioner` with a
 * caller-supplied comparator.
 */
export class RangePartitioner<K> {
  constructor(opts: { compare: (a: K, b: K) => number; partitions?: readonly Partition<K>[] });

  /** Find the partition that owns a key. O(log N). */
  partitionForKey(key: K): Partition<K> | null;

  /**
   * Split a partition at a key. Returns the two resulting partitions.
   * The split key becomes the lo of the right side, hi of the left side.
   */
  split(partitionId: PartitionId, splitKey: K): [Partition<K>, Partition<K>];

  /**
   * Merge two adjacent partitions. Throws if they are not adjacent.
   */
  merge(leftId: PartitionId, rightId: PartitionId): Partition<K>;

  /**
   * Forward iteration across all partitions in order, yielding the
   * partition for each contiguous segment of key space. Used by callers
   * that want to dispatch a scan across multiple partitions.
   */
  iterate(opts?: { lo?: K | null; hi?: K | null }): IterableIterator<Partition<K>>;

  /** As above, reverse order. */
  iterateReverse(opts?: { lo?: K | null; hi?: K | null }): IterableIterator<Partition<K>>;

  /** Snapshot view (PartitionMap impl). */
  snapshot(): PartitionMap<K>;
}
```

### B1 — `RequestCoordinator`

**File**: `src/cluster/coordinator/RequestCoordinator.ts`

```ts
/**
 * Generic coordinator pattern — a node receives a request, picks the
 * partition + replicas, fans out to the chosen replicas, aggregates
 * responses according to the consistency level.
 *
 * Doesn't implement any specific protocol. Used by:
 *   - Raft (B1 wraps existing Raft propose)
 *   - Quorum (B2 plugs in here)
 *   - Future user-space protocols
 *
 * The replica fan-out strategy is provided by the caller via {@link FanOut}.
 */
export class RequestCoordinator<TReq, TResp> {
  constructor(opts: {
    /**
     * Partition lookup — given a request, return the partition that owns
     * the affected key range. Coordinator does NOT know how to extract
     * keys from requests — caller provides the resolver.
     */
    resolvePartition(req: TReq): Partition<unknown>;

    /** Fan-out function: given a partition and replicas, dispatch + aggregate. */
    fanOut: FanOut<TReq, TResp>;

    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });

  /**
   * Coordinate a single request. The coordinator resolves the partition,
   * picks replicas per the partition's replication policy, and invokes
   * the fan-out function. Returns the aggregated response.
   */
  coordinate(req: TReq, opts: CoordinateOptions): Promise<TResp>;
}

export interface CoordinateOptions {
  consistency: ConsistencyLevel;
  /** Per-call timeout in ms. */
  timeoutMs?: number;
}

/**
 * Caller-supplied fan-out. Receives the partition the coordinator picked,
 * the consistency level, and the request payload. Returns the aggregated
 * response.
 */
export type FanOut<TReq, TResp> = (
  partition: Partition<unknown>,
  consistency: ConsistencyLevel,
  req: TReq,
  signal: AbortSignal,
) => Promise<TResp>;
```

### B2 — Quorum read/write protocol

**File**: `src/cluster/quorum/QuorumProtocol.ts`

```ts
/**
 * Dynamo-style quorum read/write. Coordinator picks RF replicas, sends the
 * op to all of them, waits for W (write) or R (read) acks, applies hinted
 * handoff for replicas that don't ack in time.
 *
 * Replica state is opaque to the protocol — caller plugs in a `ReplicaOp`
 * that performs the actual read/write on a replica.
 *
 * Configured via the partition's `ReplicationPolicy` of kind `'quorum'`.
 */
export class QuorumProtocol<TReq, TResp> implements ConsistencyAware {
  readonly supportedLevels = ['ONE', 'QUORUM', 'ALL'] as const;

  constructor(opts: {
    /** Replica RPC; runs the op on a single replica. */
    replicaOp: ReplicaOp<TReq, TResp>;
    /** Aggregator combines replica responses into a single result. */
    aggregator: ResponseAggregator<TResp>;
    /** Hinted handoff for unavailable replicas. */
    handoff: HintedHandoffQueue;
    /** Local node id. */
    localNodeId: NodeId;
    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });

  /**
   * Execute an op against a partition with the requested consistency.
   * Throws `QuorumNotReachedError` if fewer than R/W replicas respond
   * within the timeout.
   */
  execute(
    partition: Partition<unknown>,
    req: TReq,
    consistency: ConsistencyLevel,
    timeoutMs: number,
  ): Promise<TResp>;
}

export type ReplicaOp<TReq, TResp> = (
  replica: NodeId,
  req: TReq,
  signal: AbortSignal,
) => Promise<TResp>;

export interface ResponseAggregator<TResp> {
  /** Decide the winning response from N replica responses (read repair lives here too). */
  aggregate(responses: readonly TResp[]): TResp;
}

export class QuorumNotReachedError extends Error {
  constructor(public readonly required: number, public readonly received: number) {
    super(`quorum not reached: required ${required}, received ${received}`);
  }
}
```

### B3 — `ChangeFeed<K,V>` + secondary-index hook (C2)

**File**: `src/cluster/changefeed/ChangeFeed.ts`

```ts
/**
 * Per-partition append-only mutation log. Consumers subscribe with a
 * cursor and receive every state change. The cursor is opaque; survive
 * across reconnects.
 *
 * Primary use cases:
 *   - DynamoDB-style streams
 *   - Async secondary-index updates (the C2 hook)
 *   - Materialized views
 *   - External replication (downstream sinks)
 *
 * Library ships:
 *   - `ChangeFeed<K,V>` interface
 *   - `InMemoryChangeFeed` — bounded ring buffer (lossy if consumer falls behind)
 *
 * Library does NOT ship a durable change-feed implementation; consumers
 * with durability requirements wire one over WAL or RaftLog.
 */
export interface ChangeFeed<K, V> {
  /** Partition this feed is bound to. */
  readonly partitionId: PartitionId;

  /** Append a mutation. Called from inside the apply path; must be sync. */
  publish(mutation: Mutation<K, V>): void;

  /**
   * Subscribe from a cursor. Returns an async iterator of mutations.
   * Cursor `null` means "from the beginning" (or oldest available, for
   * lossy impls).
   */
  subscribe(cursor: Cursor | null): AsyncIterable<MutationWithCursor<K, V>>;

  /** Optional lifecycle. */
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

export type Cursor = string;

export interface Mutation<K, V> {
  readonly type: 'put' | 'delete';
  readonly key: K;
  readonly value: V | undefined; // undefined for delete
  readonly previousValue: V | undefined; // undefined if first write
  readonly timestamp: number; // ms epoch
}

export interface MutationWithCursor<K, V> extends Mutation<K, V> {
  readonly cursor: Cursor;
}

/**
 * C2 — secondary-index hook. Library ships the interface only. Consumers
 * implement the index type itself (the library's job ends at the seam).
 */
export interface SecondaryIndexHook<K, V> {
  /**
   * Called for every mutation on the primary partition. Implementations
   * should be fast and non-throwing; throwing kills the apply path.
   * Heavy work (writing to a separate partition) belongs in async fan-out
   * driven by the ChangeFeed.
   */
  onMutation(m: Mutation<K, V>): void;
}
```

### C1 — Anti-entropy / Merkle sync

**File**: `src/cluster/antientropy/MerkleSyncer.ts`

```ts
/**
 * Background reconciliation between replicas of a partition. Each replica
 * builds a Merkle tree over its KVStore contents; the syncer compares
 * trees pairwise and exchanges diverging key ranges.
 *
 * The KVStore is the source of truth. The syncer is a *background* process
 * — it doesn't block reads/writes, doesn't violate consistency level
 * guarantees, and handles arbitrary divergence (including dropped writes
 * during partitions).
 */
export class MerkleSyncer<K, V> {
  constructor(opts: {
    partition: Partition<K>;
    localNodeId: NodeId;
    /** Per-replica KVStore access (RPC; library does not impose a transport). */
    fetchSubtree: (replica: NodeId, range: KeyRange<K>) => Promise<MerkleSubtree<K>>;
    fetchValues: (replica: NodeId, keys: readonly K[]) => Promise<readonly KVEntry<K, V>[]>;
    /** Local store to read from / write into for repair. */
    localStore: KVStore<K, V>;
    /** Conflict resolution; library does not impose CRDT/LWW choice. */
    resolve: ConflictResolver<V>;
    /** Sweep cadence. */
    intervalMs: number;
    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });

  start(): Promise<void>;
  stop(): Promise<void>;

  /** Force a single sweep now (returns when the sweep completes). */
  sync(): Promise<SyncResult>;
}

export interface MerkleSubtree<K> {
  readonly range: KeyRange<K>;
  readonly hash: string;
  readonly children: readonly MerkleSubtree<K>[]; // empty at leaves
}

export interface ConflictResolver<V> {
  resolve(local: V | undefined, remote: V | undefined): V | undefined;
}

export interface SyncResult {
  readonly keysCompared: number;
  readonly keysRepaired: number;
  readonly bytesExchanged: number;
}
```

### C3 — Cross-DC replication

**File**: `src/cluster/replication/CrossDCReplicator.ts`

```ts
/**
 * Cross-cluster (cross-region) replication. Streams ChangeFeed mutations
 * from a source cluster to a destination cluster over a pluggable transport.
 *
 * Topology: many-to-many. Each cluster runs N replicators (one per
 * remote peer cluster). Loops are prevented via cluster-id origin tag on
 * each mutation.
 */
export class CrossDCReplicator<K, V> {
  constructor(opts: {
    localClusterId: ClusterId;
    /** Remote cluster to replicate TO. */
    remoteClusterId: ClusterId;
    /** Source change feeds (one per locally-owned partition). */
    sourceFeeds: readonly ChangeFeed<K, V>[];
    /** Cursor store — survives restart, per (partition, remoteCluster). */
    cursorStore: CrossDCCursorStore;
    /** Apply mutation on the remote side; library doesn't impose RPC shape. */
    apply: (remote: ClusterId, mutation: Mutation<K, V>) => Promise<void>;
    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });

  start(): Promise<void>;
  stop(): Promise<void>;

  /** Lag in mutations behind the source. Per partition. */
  lag(): Promise<readonly { partitionId: PartitionId; lag: number }[]>;
}

export type ClusterId = string;

export interface CrossDCCursorStore {
  load(partitionId: PartitionId, remoteCluster: ClusterId): Promise<Cursor | null>;
  save(partitionId: PartitionId, remoteCluster: ClusterId, cursor: Cursor): Promise<void>;
}
```

### C4 — Multi-key transactions

**File**: `src/cluster/transaction/TransactionCoordinator.ts`

```ts
/**
 * Calvin-style deterministic transaction coordinator. Operates over
 * multiple partitions; uses the partition map's RaftGroups for ordering
 * within each partition; uses a deterministic global sequencer to order
 * transactions across partitions.
 *
 * NOT 2PC. The library implements the "deterministic ordering + per-
 * partition apply" strategy because it composes cleanly with Multi-Raft:
 * each Raft group applies its slice of the ordered transaction in
 * isolation, and global atomicity follows from determinism.
 */
export class TransactionCoordinator<TOp> {
  constructor(opts: {
    /** Sequencer assigns a global order to transactions. */
    sequencer: TransactionSequencer;
    /** Per-partition executor. Library doesn't impose the executor shape. */
    executor: TransactionExecutor<TOp>;
    /** Partition resolver — given an op, which partition does it touch? */
    partitionsFor: (tx: Transaction<TOp>) => readonly PartitionId[];
    /** Optional metrics. */
    metrics?: MetricsRegistry;
  });

  submit(tx: Transaction<TOp>): Promise<TransactionResult>;
}

export interface Transaction<TOp> {
  readonly id: TransactionId;
  /** Ops in user-supplied order. The coordinator does NOT reorder. */
  readonly ops: readonly TOp[];
}

export type TransactionId = string;

export interface TransactionSequencer {
  /** Append a tx; returns the global order index. */
  append(tx: Transaction<unknown>): Promise<number>;
}

export interface TransactionExecutor<TOp> {
  /** Apply an op on a single partition. Must be deterministic. */
  apply(partitionId: PartitionId, op: TOp, txOrder: number): Promise<TransactionStepResult>;
}

export interface TransactionResult {
  readonly id: TransactionId;
  readonly status: 'committed' | 'aborted';
  readonly steps: readonly TransactionStepResult[];
}

export interface TransactionStepResult {
  readonly partitionId: PartitionId;
  readonly status: 'ok' | 'failed';
  readonly error?: Error;
}
```

### C5 — LSM compaction primitives

**File**: `src/persistence/kv/lsm/CompactionPolicy.ts`

```ts
/**
 * LSM compaction primitives. Library ships interfaces + a leveled-policy
 * reference implementation; consumers plug their LSM-tree storage in.
 *
 * Library does NOT ship an LSM storage backend itself. C5 is the seam
 * for consumers that want one — the policy decides WHEN to compact and
 * WHICH segments; the consumer's storage decides HOW.
 */
export interface CompactionPolicy {
  /**
   * Decide whether and what to compact, given current segment metadata.
   * Returns an empty array when nothing should compact.
   */
  plan(state: CompactionState): readonly CompactionTask[];
}

export interface CompactionState {
  readonly segments: readonly SegmentMeta[];
  /** Bytes per level; level 0 is the freshest. */
  readonly levels: readonly LevelStats[];
}

export interface SegmentMeta {
  readonly id: SegmentId;
  readonly level: number;
  readonly sizeBytes: number;
  readonly keyRange: KeyRange<unknown>;
  readonly tombstoneCount: number;
  readonly createdAtMs: number;
}

export type SegmentId = string;

export interface LevelStats {
  readonly level: number;
  readonly sizeBytes: number;
  readonly segmentCount: number;
}

export interface CompactionTask {
  readonly inputSegmentIds: readonly SegmentId[];
  readonly outputLevel: number;
  /** Caller-defined priority; policy returns priority-sorted. */
  readonly priority: number;
}

/**
 * Leveled-compaction reference policy (mirrors LevelDB / RocksDB classic
 * leveled). Consumer storage plugs this in via `CompactionScheduler`.
 */
export class LeveledCompactionPolicy implements CompactionPolicy {
  constructor(opts: {
    levelSizeMultiplier: number; // default 10
    level0FileLimit: number; // default 4
    maxLevels: number; // default 7
  });
  plan(state: CompactionState): readonly CompactionTask[];
}

/**
 * Drives the policy on a cadence; the consumer's storage executes tasks.
 */
export class CompactionScheduler {
  constructor(opts: {
    policy: CompactionPolicy;
    /** Read current segment state (consumer's storage exposes this). */
    readState: () => CompactionState;
    /** Execute a compaction task (consumer's storage does the work). */
    execute: (task: CompactionTask) => Promise<void>;
    intervalMs: number;
  });

  start(): Promise<void>;
  stop(): Promise<void>;
}
```

---

## Cross-cutting rules

These apply to every Phase A/B/C agent.

### Rule 1 — Interfaces are LAW
The contracts above are the merge contract. Don't change interface signatures, file paths, or type parameter shapes. If you think a contract is wrong, **surface it back** in your final report; do not alter silently.

### Rule 2 — In-memory references only
Every interface ships with an in-memory reference implementation. The library does NOT ship filesystem / network / database defaults. Consumers bring backends.

### Rule 3 — No application-shaped code
A queue is not a partition primitive; a streaming aggregator is not a coordinator primitive. If you find yourself writing something a consumer would write, you've gone too far.

### Rule 4 — Worktree isolation
Your absolute working directory is your worktree path. Do NOT write to `/Users/dev/Projects/distributed-core` (the main repo). All edits go in the worktree. Verify with `pwd` before any write.

### Rule 5 — Backwards compat
No wire-format breaks. All new types are additive. If your work touches `RaftLogEntry`, `RaftCommand`, or any wire-serialized type, your brief MUST call it out — and the answer is almost always "add a new optional field, don't change existing fields".

### Rule 6 — Failure surface
If you discover an unstated upstream dependency, surface it in your final report instead of inventing a workaround. The merge wave knows how to integrate; don't try to.
