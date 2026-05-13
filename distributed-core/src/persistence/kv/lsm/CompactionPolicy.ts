/**
 * LSM compaction primitives. Library ships interfaces + a leveled-policy
 * reference implementation; consumers plug their LSM-tree storage in.
 *
 * Library does NOT ship an LSM storage backend itself. C5 is the seam
 * for consumers that want one — the policy decides WHEN to compact and
 * WHICH segments; the consumer's storage decides HOW.
 *
 * Paper-contract dependencies:
 *   - A1 — `KeyRange<K>` (used inside `SegmentMeta`).
 *
 * `KeyRange` is stubbed locally here until A1 lands; the merge wave wires
 * the import to `src/cluster/partition/Partition.ts`. The stub mirrors
 * the contract verbatim from `00-system-context.md`.
 */

// `KeyRange<K>` is owned by A1 (`src/cluster/partition`). Re-export so
// LSM consumers don't need a second import path.
export type { KeyRange } from '../../../cluster/partition';
import type { KeyRange } from '../../../cluster/partition';

export type SegmentId = string;

export interface SegmentMeta {
  readonly id: SegmentId;
  readonly level: number;
  readonly sizeBytes: number;
  readonly keyRange: KeyRange<unknown>;
  readonly tombstoneCount: number;
  readonly createdAtMs: number;
}

export interface LevelStats {
  readonly level: number;
  readonly sizeBytes: number;
  readonly segmentCount: number;
}

export interface CompactionState {
  readonly segments: readonly SegmentMeta[];
  /** Bytes per level; level 0 is the freshest. */
  readonly levels: readonly LevelStats[];
}

export interface CompactionTask {
  readonly inputSegmentIds: readonly SegmentId[];
  readonly outputLevel: number;
  /** Caller-defined priority; policy returns priority-sorted ascending. */
  readonly priority: number;
}

/**
 * Decide WHEN to compact and WHICH segments. Returns an empty array when
 * nothing should compact. Tasks are returned priority-sorted (ascending).
 */
export interface CompactionPolicy {
  plan(state: CompactionState): readonly CompactionTask[];
}
