/**
 * `Partition<K>` — the unit of placement, replication, and consensus
 * (Phase A1).
 *
 * A partition is a routing/ownership descriptor; it carries no data of its
 * own. Implementations of "partitioned protocols" exist as:
 *
 *   - Raft-replicated partition (CP) — backed by `RaftGroup`
 *   - Quorum-replicated partition (AP) — backed by the quorum protocol (B2)
 *   - Single-node partition — degenerate case (tests, local-only)
 *
 * Partition records are immutable per snapshot of the partition map.
 * Membership changes (split, merge, reassign) produce a new {@link Partition}
 * record with a bumped `version`.
 *
 * The contract in this file is LAW per
 * `docs/specs/library-expansion/00-system-context.md` section A1. Do not
 * change the interface signature without surfacing the disagreement back
 * to the rollout owner.
 */

import type { KeyRange, NodeId, PartitionId, ReplicationPolicy } from './types';

/**
 * Immutable descriptor of a partition. Construct via {@link makePartition};
 * never mutate the returned record.
 */
export interface Partition<K = unknown> {
  /** Stable id, unique within a cluster. */
  readonly id: PartitionId;

  /**
   * Key range this partition owns. For hash partitioning this is a
   * `{ lo, hi }` over hash space; for range partitioning this is a
   * `{ lo, hi }` over the ordered key domain. `null` on either side means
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

/**
 * Builder for partition records. Partitions themselves are immutable
 * snapshots; callers that need to evolve a partition construct a new
 * record via this helper. Useful in tests and in routing layers that own
 * the partition map.
 *
 * Defaults:
 *   - `replicas` → `[]`
 *   - `version`  → `0`
 *
 * The returned record is deeply frozen: callers can safely share it across
 * subsystems without defensive copying. Mutations to the input options
 * after construction do NOT affect the returned partition.
 */
export function makePartition<K>(p: {
  id: PartitionId;
  keyRange: KeyRange<K>;
  owner: NodeId;
  replicas?: readonly NodeId[];
  replicationPolicy: ReplicationPolicy;
  version?: number;
}): Partition<K> {
  // Defensive copies — input arrays/objects must not mutate the result.
  const keyRange: KeyRange<K> = Object.freeze({
    lo: p.keyRange.lo,
    hi: p.keyRange.hi,
  });

  const replicas: readonly NodeId[] = Object.freeze(
    p.replicas ? [...p.replicas] : [],
  );

  // Replication policy is a discriminated union of plain records; freeze a
  // shallow copy so callers can't mutate the discriminator or its fields.
  const replicationPolicy: ReplicationPolicy = Object.freeze({
    ...p.replicationPolicy,
  }) as ReplicationPolicy;

  const partition: Partition<K> = Object.freeze({
    id: p.id,
    keyRange,
    owner: p.owner,
    replicas,
    replicationPolicy,
    version: p.version ?? 0,
  });

  return partition;
}
