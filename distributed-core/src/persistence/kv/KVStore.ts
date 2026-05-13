/**
 * Per-partition K/V storage interface (Phase A2 / library-expansion rollout).
 *
 * `KVStore<K,V>` is the keyed-storage analogue of `QueueStore`: a pluggable
 * persistence boundary that the library exposes as an interface with an
 * in-memory reference implementation. The library does NOT ship a filesystem
 * default — per the foundation rollout's "Integration pattern — REQUIRED"
 * rule, persistence backends are consumer-supplied. Filesystem defaults
 * invite "just for now" production wiring and compete with the consumer's
 * real infrastructure.
 *
 * Library ships:
 *   - `KVStore<K,V>`     — this interface
 *   - `MemoryKVStore`    — in-memory ordered-map reference impl
 *   - Contract test suite (re-exportable from the test tree) so consumer
 *     impls can self-test against the spec.
 *
 * Implementations MUST be safe to call without external serialization.
 * In-memory is naturally serialized by the JS event loop; persistent impls
 * are responsible for their own concurrency.
 *
 * Range-scan semantics:
 *   - `lo`/`hi` are bounds on the key domain. `null` (or omitted) means
 *     unbounded on that side.
 *   - `loInclusive` defaults `true`; `hiInclusive` defaults `false` —
 *     half-open ranges by default, mirroring most range-scan APIs.
 *   - `limit` caps the number of yielded entries; `0` yields nothing.
 *
 * NOTE on `PartitionId`: A1 introduces the canonical `Partition<K>` type
 * (`src/cluster/partition/Partition.ts`); A2 ships ahead of A1 and
 * re-declares `PartitionId` here as a string alias matching the A1 contract
 * exactly. When A1 lands the alias becomes a `re-export from`/structural
 * match — no signature change to the public surface here.
 */

// PartitionId is owned by A1 (`src/cluster/partition`). Re-exported here
// so A2 consumers don't need a second import path.
export type { PartitionId } from '../../cluster/partition';
import type { PartitionId } from '../../cluster/partition';

export interface KVEntry<K, V> {
  readonly key: K;
  readonly value: V;
}

export interface ScanOptions<K> {
  /** Lower bound. `null` or absent => unbounded below. */
  lo?: K | null;
  /** Upper bound. `null` or absent => unbounded above. */
  hi?: K | null;
  /** Include `lo` itself. Default `true`. */
  loInclusive?: boolean;
  /** Include `hi` itself. Default `false` (half-open). */
  hiInclusive?: boolean;
  /** Maximum number of entries to yield. `0` yields nothing. */
  limit?: number;
}

export interface KVSnapshot<K, V> {
  /** Key-sorted entries at the time of the snapshot. */
  readonly entries: readonly KVEntry<K, V>[];
  /** SHA-256 hex of the canonical encoding of `entries`. */
  readonly checksum: string;
}

/**
 * Per-partition keyed storage. Mirrors `QueueStore` for the keyed-with-range
 * shape; see the file-level docstring for design rationale.
 */
export interface KVStore<K, V> {
  /** Get the value for a key, or `undefined` if absent. */
  get(key: K): Promise<V | undefined>;

  /** Set the value for a key. Overwrites any existing value. */
  put(key: K, value: V): Promise<void>;

  /** Delete a key. No-op if absent. */
  delete(key: K): Promise<void>;

  /**
   * Forward range scan. `lo`/`hi` may be null for unbounded; `loInclusive`
   * defaults `true`, `hiInclusive` defaults `false` (half-open).
   *
   * MUST be lazy: implementations should yield entries one at a time, not
   * materialize the whole range up-front.
   */
  scan(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>>;

  /**
   * Reverse range scan. Same bounds semantics as {@link KVStore.scan}; entries
   * yielded in descending key order.
   */
  scanReverse(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>>;

  /** Total entry count. May be O(n) for some impls. */
  size(): Promise<number>;

  /** Snapshot for replication / compaction. */
  snapshot(): Promise<KVSnapshot<K, V>>;

  /** Restore from a snapshot. Replaces current contents atomically. */
  restore(snap: KVSnapshot<K, V>): Promise<void>;

  /**
   * Optional lifecycle hook. Persistent impls open file handles / recover
   * state here. In-memory impls may omit this.
   */
  start?(): Promise<void>;

  /**
   * Optional lifecycle hook. Persistent impls close file handles here.
   * In-memory impls may omit this.
   */
  stop?(): Promise<void>;
}

/**
 * Factory matching the `QueueStoreFactory` pattern. A coordinator that
 * manages multiple partitions calls the factory once per partition to get a
 * dedicated `KVStore` for that partition.
 */
export type KVStoreFactory<K, V> = (partitionId: PartitionId) => KVStore<K, V>;

// ---------------------------------------------------------------------------
// U6 — paginated scan with opaque cursor
// ---------------------------------------------------------------------------

/**
 * Opaque cursor handed back from `PaginatedKVStore.scanPaged` /
 * `scanPagedReverse`. Consumers MUST treat the `opaque` string as a black
 * box — the encoding is implementation-defined and may change. Pass the
 * cursor unmodified back into a subsequent paged-scan call to resume.
 *
 * Cursors are session-scoped: persistent durability across process restarts
 * and tamper-resistance / signing are explicitly out of scope.
 */
export interface ScanCursor {
  /** Implementation-defined encoding. Treat as opaque. */
  readonly opaque: string;
}

/**
 * Options for a paginated scan. Extends {@link ScanOptions} with a `cursor`
 * to resume from a previously-returned position. When `cursor` is set, the
 * `lo`/`hi` bounds still apply — the cursor only narrows the start of the
 * range further (forward) or the end (reverse).
 *
 * A forward cursor MUST NOT be passed to `scanPagedReverse` and vice versa;
 * implementations throw on direction mismatch.
 */
export interface PagedScanOptions<K> extends ScanOptions<K> {
  /** Resume from a previously-returned cursor. */
  cursor?: ScanCursor;
}

/**
 * Result of a paginated scan. `entries` is the next page (up to `limit`);
 * `nextCursor` is non-null when more entries remain in the requested range
 * and null when the scan has reached the end.
 */
export interface PagedScanResult<K, V> {
  readonly entries: readonly KVEntry<K, V>[];
  /** Null when the scan has reached the end of the requested range. */
  readonly nextCursor: ScanCursor | null;
}

/**
 * Range scan with paginated cursor. Sibling to {@link KVStore.scan} /
 * {@link KVStore.scanReverse} — same bounds semantics, but returns a
 * chunk + opaque cursor rather than a lazy iterable. Used by consumer-side
 * APIs that need to expose pagination tokens (e.g. DynamoDB
 * `LastEvaluatedKey`, Cassandra paging state).
 *
 * A `PaginatedKVStore<K,V>` is also a `KVStore<K,V>` — `scan`/`scanReverse`
 * remain unchanged.
 */
export interface PaginatedKVStore<K, V> extends KVStore<K, V> {
  /**
   * Forward paged scan. Returns up to `opts.limit` entries within the
   * `[lo, hi)` range (or whichever inclusivity flags are set). When more
   * entries remain in-range, `nextCursor` is non-null; pass it back into
   * a subsequent call to resume just AFTER the last returned key.
   *
   * `limit: 0` yields no entries and a null cursor.
   * Empty range or fully-consumed range yields no entries and a null cursor.
   */
  scanPaged(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>>;

  /**
   * Reverse paged scan. Same shape as {@link PaginatedKVStore.scanPaged};
   * cursor resumes just BEFORE the last returned key (i.e. continues
   * descending from the next-lower key).
   */
  scanPagedReverse(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>>;
}
