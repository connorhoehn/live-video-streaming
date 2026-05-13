/**
 * Time-window compaction policy. Mirrors Cassandra's TWCS
 * (TimeWindowCompactionStrategy) — designed for time-series workloads
 * where each window has a natural retention.
 *
 * Algorithm:
 *  1. Group segments by time window: `windowKey = floor(createdAtMs / windowMs)`.
 *  2. For the CURRENT window (windowKey == latest): apply
 *     `withinWindowPolicy` (default: no compaction).
 *  3. For older windows: schedule a single compaction per window that
 *     merges ALL segments in the window into one segment. Older windows
 *     are immutable post-compaction.
 *  4. Skip windows with only 1 segment.
 *
 * Output level convention: TWCS does not level its output — segments
 * stay at level 0. We mirror that here regardless of the input level.
 */

import type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
  LevelStats,
  SegmentMeta,
} from './CompactionPolicy';

export interface TimeWindowCompactionPolicyOptions {
  /** Window size in ms. */
  readonly windowMs: number;
  /**
   * Compaction strategy applied within the CURRENT (latest) window.
   * Default: no compaction within the current window.
   */
  readonly withinWindowPolicy?: CompactionPolicy;
}

export class TimeWindowCompactionPolicy implements CompactionPolicy {
  private readonly windowMs: number;
  private readonly withinWindowPolicy: CompactionPolicy | undefined;

  constructor(opts: TimeWindowCompactionPolicyOptions) {
    if (!opts || typeof opts.windowMs !== 'number') {
      throw new TypeError('windowMs is required');
    }
    if (opts.windowMs <= 0) {
      throw new RangeError(`windowMs must be > 0 (got ${opts.windowMs})`);
    }
    this.windowMs = opts.windowMs;
    this.withinWindowPolicy = opts.withinWindowPolicy;
  }

  plan(state: CompactionState): readonly CompactionTask[] {
    if (state.segments.length === 0) return [];

    const byWindow = groupByWindow(state.segments, this.windowMs);
    if (byWindow.size === 0) return [];

    const sortedKeys = [...byWindow.keys()].sort((a, b) => a - b);
    const latestKey = sortedKeys[sortedKeys.length - 1]!;

    const tasks: CompactionTask[] = [];

    // Older windows: one compaction per window, merging all segments.
    // Skip windows with only 1 segment.
    for (const key of sortedKeys) {
      if (key === latestKey) continue;
      const segs = byWindow.get(key)!;
      if (segs.length < 2) continue;
      // Stable order for determinism.
      const sorted = [...segs].sort((a, b) => a.createdAtMs - b.createdAtMs);
      tasks.push({
        inputSegmentIds: sorted.map((s) => s.id),
        // TWCS keeps output at level 0.
        outputLevel: 0,
        // Older windows compact first (lower window key = lower priority).
        priority: key,
      });
    }

    // Current window: delegate to withinWindowPolicy if provided.
    if (this.withinWindowPolicy) {
      const currentSegs = byWindow.get(latestKey) ?? [];
      const subState = makeSubState(currentSegs);
      const subTasks = this.withinWindowPolicy.plan(subState);
      for (const t of subTasks) {
        tasks.push({
          inputSegmentIds: t.inputSegmentIds,
          outputLevel: t.outputLevel,
          // Push current-window tasks AFTER older-window tasks. Cassandra
          // semantics: older windows are higher-value to compact (closer
          // to immutable / dropped via TTL).
          priority: latestKey + 1 + t.priority,
        });
      }
    }

    return tasks.sort((a, b) => a.priority - b.priority);
  }
}

function groupByWindow(
  segments: readonly SegmentMeta[],
  windowMs: number,
): Map<number, SegmentMeta[]> {
  const out = new Map<number, SegmentMeta[]>();
  for (const seg of segments) {
    const key = Math.floor(seg.createdAtMs / windowMs);
    const arr = out.get(key);
    if (arr) arr.push(seg);
    else out.set(key, [seg]);
  }
  return out;
}

function makeSubState(segments: readonly SegmentMeta[]): CompactionState {
  const byLevel = new Map<number, LevelStats>();
  for (const s of segments) {
    const cur = byLevel.get(s.level);
    if (cur) {
      byLevel.set(s.level, {
        level: s.level,
        sizeBytes: cur.sizeBytes + s.sizeBytes,
        segmentCount: cur.segmentCount + 1,
      });
    } else {
      byLevel.set(s.level, {
        level: s.level,
        sizeBytes: s.sizeBytes,
        segmentCount: 1,
      });
    }
  }
  return {
    segments,
    levels: [...byLevel.values()].sort((a, b) => a.level - b.level),
  };
}
