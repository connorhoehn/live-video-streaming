/**
 * `PartitionMap<K>` — read-only snapshot of the cluster's partition layout
 * (Phase A1).
 *
 * Routing layers consume the {@link PartitionMap} interface and never
 * mutate it directly. Implementations that own the map (e.g. a routing
 * layer that learns partitions from gossip / Raft / config) expose their
 * own mutation surface; the in-memory reference impl
 * {@link InMemoryPartitionMap} ships `upsert` / `remove` for that purpose.
 *
 * The contract in this file is LAW per
 * `docs/specs/library-expansion/00-system-context.md` section A1. Do not
 * change the interface signature without surfacing the disagreement back
 * to the rollout owner.
 */

import type { Partition } from './Partition';
import type { PartitionId } from './types';

/**
 * Read-only snapshot of the cluster's partition map. Agents implementing
 * routing layers consume this; they do NOT mutate it directly.
 */
export interface PartitionMap<K = unknown> {
  /** All partitions in deterministic order (by `keyRange.lo`). */
  list(): readonly Partition<K>[];

  /** Look up the partition that owns a given key. */
  partitionForKey(key: K): Partition<K> | null;

  /** Look up by id. */
  byId(id: PartitionId): Partition<K> | null;

  /** Monotonic version of the entire map. Bumps on any partition change. */
  readonly version: number;
}

/**
 * In-memory reference implementation of {@link PartitionMap}.
 *
 * Partitions are sorted by `keyRange.lo`, with `null` (unbounded below)
 * sorting first. The total order across `lo` values is provided by the
 * caller-supplied `compare` function.
 *
 * Lookup uses linear scan over the sorted partition list. For partition
 * counts in the typical operational range (tens to low hundreds per
 * cluster) this is fine; consumers with much larger partition counts can
 * implement a more elaborate `PartitionMap` over their own backing store.
 *
 * `upsert` / `remove` are NOT on the {@link PartitionMap} interface —
 * routing layers consume the read-only interface and never call these.
 * They are exposed on the concrete class so the routing layer that owns
 * the map can drive mutations.
 *
 * The map's `version` bumps on any change that actually mutates a record:
 * inserting a new partition, replacing an existing partition with a
 * structurally different one, or removing an existing partition.
 * Re-inserting an identical record is idempotent and does NOT bump
 * `version`.
 */
export class InMemoryPartitionMap<K> implements PartitionMap<K> {
  private readonly compare: (a: K, b: K) => number;
  private readonly partitions = new Map<PartitionId, Partition<K>>();
  private _version = 0;

  constructor(opts: {
    compare: (a: K, b: K) => number;
    partitions?: readonly Partition<K>[];
  }) {
    this.compare = opts.compare;
    if (opts.partitions) {
      for (const p of opts.partitions) {
        this.partitions.set(p.id, p);
      }
    }
  }

  /** All partitions in deterministic order (by `keyRange.lo`, nulls first). */
  list(): readonly Partition<K>[] {
    return this.sortedPartitions();
  }

  /**
   * Look up the partition that owns a given key.
   *
   * A partition with key range `[lo, hi)` owns `key` iff:
   *   - `lo === null` OR `compare(key, lo) >= 0`, AND
   *   - `hi === null` OR `compare(key, hi) < 0`
   *
   * Returns `null` if no partition contains the key (e.g. the map has gaps
   * or is empty).
   */
  partitionForKey(key: K): Partition<K> | null {
    for (const p of this.partitions.values()) {
      const { lo, hi } = p.keyRange;
      if (lo !== null && this.compare(key, lo) < 0) continue;
      if (hi !== null && this.compare(key, hi) >= 0) continue;
      return p;
    }
    return null;
  }

  byId(id: PartitionId): Partition<K> | null {
    return this.partitions.get(id) ?? null;
  }

  get version(): number {
    return this._version;
  }

  /**
   * Insert or replace a partition record. Bumps `version` only if the
   * incoming record is structurally different from the existing one (or
   * if the id is new).
   */
  upsert(p: Partition<K>): void {
    const existing = this.partitions.get(p.id);
    if (existing && partitionsEqual(existing, p)) {
      return;
    }
    this.partitions.set(p.id, p);
    this._version++;
  }

  /**
   * Remove a partition by id. Bumps `version` if the id was present;
   * no-op (and no version bump) otherwise.
   */
  remove(id: PartitionId): void {
    if (this.partitions.delete(id)) {
      this._version++;
    }
  }

  private sortedPartitions(): readonly Partition<K>[] {
    const arr = Array.from(this.partitions.values());
    arr.sort((a, b) => this.compareLo(a.keyRange.lo, b.keyRange.lo));
    return arr;
  }

  /** Sort `null` (unbounded below) first, then by user-supplied compare. */
  private compareLo(a: K | null, b: K | null): number {
    if (a === null && b === null) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    return this.compare(a, b);
  }
}

/**
 * Structural equality for partition records. Two partitions are equal iff
 * every field in the {@link Partition} contract matches:
 *
 *   - `id`, `owner`, `version`
 *   - `keyRange.lo` and `keyRange.hi` (referential equality is sufficient
 *     for the same `K` value; the in-memory map does not deep-compare keys)
 *   - `replicas` (length + ordered element equality)
 *   - `replicationPolicy` (kind + numeric fields where applicable)
 *
 * Used by `upsert` to decide whether to bump `version`.
 */
function partitionsEqual<K>(a: Partition<K>, b: Partition<K>): boolean {
  if (a.id !== b.id) return false;
  if (a.owner !== b.owner) return false;
  if (a.version !== b.version) return false;
  if (a.keyRange.lo !== b.keyRange.lo) return false;
  if (a.keyRange.hi !== b.keyRange.hi) return false;
  if (a.replicas.length !== b.replicas.length) return false;
  for (let i = 0; i < a.replicas.length; i++) {
    if (a.replicas[i] !== b.replicas[i]) return false;
  }
  return replicationPolicyEqual(a.replicationPolicy, b.replicationPolicy);
}

function replicationPolicyEqual(
  a: Partition['replicationPolicy'],
  b: Partition['replicationPolicy'],
): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'raft':
      return a.quorumSize === (b as typeof a).quorumSize;
    case 'quorum': {
      const bb = b as typeof a;
      return a.rf === bb.rf && a.r === bb.r && a.w === bb.w;
    }
    case 'single':
      return true;
    default: {
      const _exhaustive: never = a;
      throw new Error(`unreachable replication policy kind: ${(_exhaustive as { kind: string }).kind}`);
    }
  }
}
