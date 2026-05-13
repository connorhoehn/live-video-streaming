import type {
  KeyRange,
  NodeId,
  Partition,
  PartitionId,
  PartitionMap,
  ReplicationPolicy,
} from '../cluster/partition';

/**
 * A3 — `RangePartitioner<K>`.
 *
 * Sibling to {@link ConsistentHashRing}. Partitions an ordered key domain
 * into contiguous ranges; supports split / merge and ordered iteration
 * across partitions.
 *
 * `K` must be totally ordered. The comparator is caller-supplied — the
 * library does not bake in a default key codec (Buffer ordering,
 * lexicographic strings, etc.).
 *
 * Paper contract: `docs/specs/library-expansion/00-system-context.md` § A3.
 *
 * Internal storage: an array of {@link Partition} records sorted by
 * `keyRange.lo` (nulls first), with a `Map<PartitionId, number>` for O(1)
 * id-to-index lookup.
 */
export class RangePartitioner<K> {
  private readonly compare: (a: K, b: K) => number;

  /** Partitions sorted by keyRange.lo (null lo first). */
  private partitions: Partition<K>[] = [];

  /** Partition id -> index in `this.partitions`. */
  private readonly index: Map<PartitionId, number> = new Map();

  /** Monotonic version counter for snapshot views. */
  private mapVersion = 0;

  constructor(opts: {
    compare: (a: K, b: K) => number;
    partitions?: readonly Partition<K>[];
  }) {
    this.compare = opts.compare;
    if (opts.partitions && opts.partitions.length > 0) {
      const sorted = [...opts.partitions].sort((a, b) =>
        this.compareLo(a.keyRange.lo, b.keyRange.lo),
      );
      this.assertContiguousAndDisjoint(sorted);
      this.partitions = sorted;
      this.rebuildIndex();
    }
    this.mapVersion = 1;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Find the partition that owns a key. O(log N).
   *
   * Range semantics: `lo` is inclusive, `hi` is exclusive. `null` lo means
   * unbounded below; `null` hi means unbounded above.
   */
  partitionForKey(key: K): Partition<K> | null {
    if (this.partitions.length === 0) {
      return null;
    }

    // Binary search for the rightmost partition whose lo <= key.
    let lo = 0;
    let hi = this.partitions.length - 1;
    let result = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const p = this.partitions[mid]!;
      if (this.keyGteLo(key, p.keyRange.lo)) {
        result = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (result < 0) {
      return null;
    }

    const candidate = this.partitions[result]!;
    if (!this.keyLtHi(key, candidate.keyRange.hi)) {
      return null;
    }
    return candidate;
  }

  /**
   * Split a partition at a key. Returns the two resulting partitions.
   *
   * - The split key becomes the `hi` of the left (exclusive) and the `lo`
   *   of the right (inclusive).
   * - Owner / replicas / replication policy are preserved on both sides.
   * - Each new partition's version is `old.version + 1`.
   * - Throws if `splitKey` is at the partition's `lo` (would create an
   *   empty left), at the partition's `hi` (empty right), or outside
   *   the partition's range entirely.
   */
  split(partitionId: PartitionId, splitKey: K): [Partition<K>, Partition<K>] {
    const idx = this.index.get(partitionId);
    if (idx === undefined) {
      throw new Error(`RangePartitioner.split: unknown partition '${partitionId}'`);
    }
    const target = this.partitions[idx]!;
    const { lo, hi } = target.keyRange;

    // splitKey must lie strictly inside (lo, hi).
    // - splitKey < lo → outside on the left
    // - splitKey == lo → would produce empty left
    // - splitKey >= hi → outside on the right (or empty right)
    if (lo !== null && this.compare(splitKey, lo) <= 0) {
      throw new Error(
        `RangePartitioner.split: splitKey is at or before partition lo for '${partitionId}'`,
      );
    }
    if (hi !== null && this.compare(splitKey, hi) >= 0) {
      throw new Error(
        `RangePartitioner.split: splitKey is at or after partition hi for '${partitionId}'`,
      );
    }

    const nextVersion = target.version + 1;
    const left: Partition<K> = {
      id: `${target.id}-l`,
      keyRange: { lo, hi: splitKey },
      owner: target.owner,
      replicas: target.replicas,
      replicationPolicy: target.replicationPolicy,
      version: nextVersion,
    };
    const right: Partition<K> = {
      id: `${target.id}-r`,
      keyRange: { lo: splitKey, hi },
      owner: target.owner,
      replicas: target.replicas,
      replicationPolicy: target.replicationPolicy,
      version: nextVersion,
    };

    // Splice in atomically.
    const next = this.partitions.slice();
    next.splice(idx, 1, left, right);
    this.partitions = next;
    this.rebuildIndex();
    this.mapVersion += 1;

    return [left, right];
  }

  /**
   * Merge two adjacent partitions into one. Returns the new partition.
   *
   * - Throws if the named partitions are not adjacent (right.lo !== left.hi
   *   per the comparator).
   * - Throws if owner / replicas / replication policy differ — the library
   *   does NOT auto-reconcile during merge; the caller surfaces the
   *   mismatch.
   * - The new partition's version is `max(left.version, right.version) + 1`.
   * - The new id is `${leftId}+${rightId}` (callers can rename via a future
   *   opts hook; the spec doesn't prescribe id shape).
   */
  merge(leftId: PartitionId, rightId: PartitionId): Partition<K> {
    const leftIdx = this.index.get(leftId);
    const rightIdx = this.index.get(rightId);
    if (leftIdx === undefined) {
      throw new Error(`RangePartitioner.merge: unknown partition '${leftId}'`);
    }
    if (rightIdx === undefined) {
      throw new Error(`RangePartitioner.merge: unknown partition '${rightId}'`);
    }
    if (rightIdx !== leftIdx + 1) {
      throw new Error(
        `RangePartitioner.merge: partitions '${leftId}' and '${rightId}' are not adjacent`,
      );
    }

    const left = this.partitions[leftIdx]!;
    const right = this.partitions[rightIdx]!;

    // Adjacency check on the actual key boundaries.
    if (
      left.keyRange.hi === null ||
      right.keyRange.lo === null ||
      this.compare(left.keyRange.hi, right.keyRange.lo) !== 0
    ) {
      throw new Error(
        `RangePartitioner.merge: partitions '${leftId}' and '${rightId}' are not adjacent`,
      );
    }

    if (left.owner !== right.owner) {
      throw new Error(
        `RangePartitioner.merge: owner mismatch ('${left.owner}' vs '${right.owner}'); ` +
          `library does not auto-reconcile`,
      );
    }
    if (!sameReplicas(left.replicas, right.replicas)) {
      throw new Error(
        `RangePartitioner.merge: replicas mismatch; library does not auto-reconcile`,
      );
    }
    if (!samePolicy(left.replicationPolicy, right.replicationPolicy)) {
      throw new Error(
        `RangePartitioner.merge: replication policy mismatch; library does not auto-reconcile`,
      );
    }

    const merged: Partition<K> = {
      id: `${left.id}+${right.id}`,
      keyRange: { lo: left.keyRange.lo, hi: right.keyRange.hi },
      owner: left.owner,
      replicas: left.replicas,
      replicationPolicy: left.replicationPolicy,
      version: Math.max(left.version, right.version) + 1,
    };

    const next = this.partitions.slice();
    next.splice(leftIdx, 2, merged);
    this.partitions = next;
    this.rebuildIndex();
    this.mapVersion += 1;

    return merged;
  }

  /**
   * Forward iteration across partitions in key order. If `opts.lo` /
   * `opts.hi` are given, partitions whose key range does not overlap
   * `[lo, hi]` are skipped.
   *
   * Synchronous: partition lookup is local.
   */
  *iterate(opts?: { lo?: K | null; hi?: K | null }): IterableIterator<Partition<K>> {
    const lo = opts?.lo ?? null;
    const hi = opts?.hi ?? null;
    for (const p of this.partitions) {
      if (this.rangesOverlap(p.keyRange, lo, hi)) {
        yield p;
      }
    }
  }

  /** Reverse iteration; same overlap semantics as {@link iterate}. */
  *iterateReverse(opts?: { lo?: K | null; hi?: K | null }): IterableIterator<Partition<K>> {
    const lo = opts?.lo ?? null;
    const hi = opts?.hi ?? null;
    for (let i = this.partitions.length - 1; i >= 0; i--) {
      const p = this.partitions[i]!;
      if (this.rangesOverlap(p.keyRange, lo, hi)) {
        yield p;
      }
    }
  }

  /**
   * Frozen {@link PartitionMap} snapshot of the current partitions.
   *
   * The snapshot's `version` is the partitioner's internal monotonic
   * counter; it bumps on every successful split / merge.
   */
  snapshot(): PartitionMap<K> {
    const frozen = Object.freeze(this.partitions.slice()) as readonly Partition<K>[];
    const idIndex = new Map<PartitionId, Partition<K>>();
    for (const p of frozen) {
      idIndex.set(p.id, p);
    }
    const compare = this.compare;
    const version = this.mapVersion;

    // Self-contained snapshot — does not observe later mutations.
    return Object.freeze({
      version,
      list(): readonly Partition<K>[] {
        return frozen;
      },
      byId(id: PartitionId): Partition<K> | null {
        return idIndex.get(id) ?? null;
      },
      partitionForKey(key: K): Partition<K> | null {
        if (frozen.length === 0) {
          return null;
        }
        let lo = 0;
        let hi = frozen.length - 1;
        let result = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const p = frozen[mid]!;
          if (gteLo(compare, key, p.keyRange.lo)) {
            result = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (result < 0) {
          return null;
        }
        const candidate = frozen[result]!;
        return ltHi(compare, key, candidate.keyRange.hi) ? candidate : null;
      },
    }) as PartitionMap<K>;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private rebuildIndex(): void {
    this.index.clear();
    for (let i = 0; i < this.partitions.length; i++) {
      this.index.set(this.partitions[i]!.id, i);
    }
  }

  /** Compare two `lo` bounds; null lo sorts before any concrete value. */
  private compareLo(a: K | null, b: K | null): number {
    if (a === null && b === null) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    return this.compare(a, b);
  }

  private keyGteLo(key: K, lo: K | null): boolean {
    return gteLo(this.compare, key, lo);
  }

  private keyLtHi(key: K, hi: K | null): boolean {
    return ltHi(this.compare, key, hi);
  }

  /** True iff `[range.lo, range.hi)` overlaps `[lo, hi)`. */
  private rangesOverlap(range: KeyRange<K>, lo: K | null, hi: K | null): boolean {
    // No overlap if range.hi <= lo (range entirely below the lower bound)
    if (lo !== null && range.hi !== null && this.compare(range.hi, lo) <= 0) {
      return false;
    }
    // No overlap if range.lo >= hi (range entirely above the upper bound)
    if (hi !== null && range.lo !== null && this.compare(range.lo, hi) >= 0) {
      return false;
    }
    return true;
  }

  /**
   * Sanity: partitions must be disjoint and contiguous-or-isolated. We
   * only enforce disjointness here (overlap is always a bug); contiguity
   * is the caller's responsibility (a partitioner with gaps is legal —
   * `partitionForKey` will return null for keys in a gap).
   */
  private assertContiguousAndDisjoint(sorted: readonly Partition<K>[]): void {
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]!;
      const curr = sorted[i]!;
      // prev.hi must be <= curr.lo (no overlap).
      if (prev.keyRange.hi === null) {
        throw new Error(
          `RangePartitioner: partition '${prev.id}' has unbounded hi but '${curr.id}' follows it`,
        );
      }
      if (curr.keyRange.lo === null) {
        throw new Error(
          `RangePartitioner: partition '${curr.id}' has unbounded lo but follows '${prev.id}'`,
        );
      }
      if (this.compare(prev.keyRange.hi, curr.keyRange.lo) > 0) {
        throw new Error(
          `RangePartitioner: overlapping partitions '${prev.id}' and '${curr.id}'`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Free helpers (shared between the partitioner and its frozen snapshot)
// ---------------------------------------------------------------------------

function gteLo<K>(
  compare: (a: K, b: K) => number,
  key: K,
  lo: K | null,
): boolean {
  if (lo === null) return true;
  return compare(key, lo) >= 0;
}

function ltHi<K>(
  compare: (a: K, b: K) => number,
  key: K,
  hi: K | null,
): boolean {
  if (hi === null) return true;
  return compare(key, hi) < 0;
}

function sameReplicas(a: readonly NodeId[], b: readonly NodeId[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePolicy(a: ReplicationPolicy, b: ReplicationPolicy): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'raft' && b.kind === 'raft') {
    return a.quorumSize === b.quorumSize;
  }
  if (a.kind === 'quorum' && b.kind === 'quorum') {
    return a.rf === b.rf && a.r === b.r && a.w === b.w;
  }
  // 'single' has no fields.
  return true;
}
