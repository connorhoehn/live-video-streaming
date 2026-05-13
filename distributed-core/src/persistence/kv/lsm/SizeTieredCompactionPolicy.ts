/**
 * Size-tiered compaction policy. Mirrors Cassandra's STCS (SizeTieredCompactionStrategy).
 *
 * Algorithm:
 *  1. Sort segments by size.
 *  2. Group into "buckets" of similar size — segments within
 *     `similarSizeTolerance` of the bucket's running average belong to
 *     the same bucket.
 *  3. Buckets with fewer than `bucketLow` segments are skipped.
 *  4. Buckets with `>= bucketLow` segments schedule a compaction merging
 *     all segments in the bucket. STCS conventionally keeps everything at
 *     level 0 — output level mirrors the inputs (always 0 in practice).
 *  5. Buckets with `>= bucketHigh` segments get priority 0 (urgent).
 *  6. Otherwise priority is the bucket's segment count (smaller buckets
 *     first to keep them small).
 *
 * The policy itself touches no I/O; it only inspects `CompactionState`.
 */

import type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
  SegmentMeta,
} from './CompactionPolicy';

export interface SizeTieredCompactionPolicyOptions {
  /** Min segments per bucket before considering compaction. Default 4. */
  readonly bucketLow?: number;
  /** Max segments per bucket before forcing urgent compaction. Default 32. */
  readonly bucketHigh?: number;
  /**
   * Tolerance ratio for "similar size". Default 0.5 (within 50% of the
   * bucket's running average).
   */
  readonly similarSizeTolerance?: number;
}

const DEFAULT_BUCKET_LOW = 4;
const DEFAULT_BUCKET_HIGH = 32;
const DEFAULT_SIMILAR_SIZE_TOLERANCE = 0.5;

export class SizeTieredCompactionPolicy implements CompactionPolicy {
  private readonly bucketLow: number;
  private readonly bucketHigh: number;
  private readonly similarSizeTolerance: number;

  constructor(opts: SizeTieredCompactionPolicyOptions = {}) {
    this.bucketLow = opts.bucketLow ?? DEFAULT_BUCKET_LOW;
    this.bucketHigh = opts.bucketHigh ?? DEFAULT_BUCKET_HIGH;
    this.similarSizeTolerance =
      opts.similarSizeTolerance ?? DEFAULT_SIMILAR_SIZE_TOLERANCE;

    if (this.bucketLow < 2) {
      throw new RangeError(`bucketLow must be >= 2 (got ${this.bucketLow})`);
    }
    if (this.bucketHigh < this.bucketLow) {
      throw new RangeError(
        `bucketHigh (${this.bucketHigh}) must be >= bucketLow (${this.bucketLow})`,
      );
    }
    if (this.similarSizeTolerance <= 0 || this.similarSizeTolerance >= 1) {
      throw new RangeError(
        `similarSizeTolerance must be in (0, 1) (got ${this.similarSizeTolerance})`,
      );
    }
  }

  plan(state: CompactionState): readonly CompactionTask[] {
    if (state.segments.length === 0) return [];

    // Sort segments by size ascending. STCS bucketing walks in size order
    // so similar-size segments cluster naturally.
    const sorted = [...state.segments].sort(
      (a, b) => a.sizeBytes - b.sizeBytes,
    );

    const buckets = this.bucketize(sorted);

    const tasks: CompactionTask[] = [];
    for (const bucket of buckets) {
      if (bucket.length < this.bucketLow) continue;
      const priority =
        bucket.length >= this.bucketHigh ? 0 : bucket.length;
      tasks.push({
        inputSegmentIds: bucket.map((s) => s.id),
        // STCS convention: stay at level 0. If a bucket somehow contains
        // segments from a non-zero level, preserve that level (mirroring
        // the input level).
        outputLevel: bucket[0]!.level,
        priority,
      });
    }

    // Priority-sorted ascending. Smaller bucket counts (and urgent
    // bucketHigh-triggered tasks at priority 0) run first.
    return tasks.sort((a, b) => a.priority - b.priority);
  }

  /**
   * Group sorted-by-size segments into buckets. A new segment joins the
   * current bucket if its size is within `similarSizeTolerance` of the
   * bucket's running average; otherwise it starts a new bucket.
   */
  private bucketize(sorted: readonly SegmentMeta[]): SegmentMeta[][] {
    const buckets: SegmentMeta[][] = [];
    let current: SegmentMeta[] = [];
    let runningAvg = 0;

    for (const seg of sorted) {
      if (current.length === 0) {
        current = [seg];
        runningAvg = seg.sizeBytes;
        continue;
      }
      const lo = runningAvg * (1 - this.similarSizeTolerance);
      const hi = runningAvg * (1 + this.similarSizeTolerance);
      if (seg.sizeBytes >= lo && seg.sizeBytes <= hi) {
        current.push(seg);
        // Recompute running average over the bucket so far.
        runningAvg =
          current.reduce((sum, s) => sum + s.sizeBytes, 0) / current.length;
      } else {
        buckets.push(current);
        current = [seg];
        runningAvg = seg.sizeBytes;
      }
    }
    if (current.length > 0) buckets.push(current);
    return buckets;
  }
}
