/**
 * LSM compaction primitives — public barrel.
 *
 * Library ships interfaces + a leveled-policy reference implementation
 * + a scheduler. The library does NOT ship an LSM tree, memtable, or
 * SSTable — those are consumer concerns. The seam is `readState` +
 * `execute`, both consumer-supplied (see `CompactionScheduler`).
 */

export type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
  KeyRange,
  LevelStats,
  SegmentId,
  SegmentMeta,
} from './CompactionPolicy';

export {
  LeveledCompactionPolicy,
  combineRanges,
  rangesOverlap,
} from './LeveledCompactionPolicy';
export type { LeveledCompactionPolicyOptions } from './LeveledCompactionPolicy';

export { SizeTieredCompactionPolicy } from './SizeTieredCompactionPolicy';
export type { SizeTieredCompactionPolicyOptions } from './SizeTieredCompactionPolicy';

export { TimeWindowCompactionPolicy } from './TimeWindowCompactionPolicy';
export type { TimeWindowCompactionPolicyOptions } from './TimeWindowCompactionPolicy';

export { CompactionScheduler } from './CompactionScheduler';
export type {
  CompactionMetricsSink,
  CompactionSchedulerOptions,
} from './CompactionScheduler';
