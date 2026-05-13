/**
 * Leveled-compaction reference policy. Mirrors LevelDB / RocksDB classic
 * leveled compaction. Consumer storage plugs this in via
 * `CompactionScheduler`; the policy itself touches no I/O.
 *
 * Algorithm:
 *  - Level 0 contains overlapping segments (recent flushes from
 *    consumer's memtable). When L0 has >= `level0FileLimit` segments,
 *    schedule an L0 -> L1 compaction. Input is the L0 segments (oldest
 *    first) plus any L1 segments overlapping their combined key range.
 *  - Level k (k >= 1) target size = `levelSizeMultiplier^k * baseSize`.
 *    When a level's bytes exceed target, pick the OLDEST segment at
 *    that level and compact it with overlapping segments at level k+1.
 *  - Tasks are returned priority-sorted ascending; lower-level
 *    compactions have lower priority numbers (run first).
 *
 * `baseSize` defaults to 10 MiB to match LevelDB's classic L1 target.
 */

import type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
  KeyRange,
  SegmentMeta,
} from './CompactionPolicy';

export interface LeveledCompactionPolicyOptions {
  /** Multiplier between adjacent level targets. Default 10. */
  readonly levelSizeMultiplier?: number;
  /** L0 segment count that triggers an L0 -> L1 compaction. Default 4. */
  readonly level0FileLimit?: number;
  /** Maximum number of levels managed. Default 7. */
  readonly maxLevels?: number;
  /** Target size of L1 in bytes. Default 10 MiB. */
  readonly baseSize?: number;
}

const DEFAULT_LEVEL_SIZE_MULTIPLIER = 10;
const DEFAULT_LEVEL0_FILE_LIMIT = 4;
const DEFAULT_MAX_LEVELS = 7;
const DEFAULT_BASE_SIZE = 10 * 1024 * 1024; // 10 MiB

export class LeveledCompactionPolicy implements CompactionPolicy {
  private readonly levelSizeMultiplier: number;
  private readonly level0FileLimit: number;
  private readonly maxLevels: number;
  private readonly baseSize: number;

  constructor(opts: LeveledCompactionPolicyOptions = {}) {
    this.levelSizeMultiplier =
      opts.levelSizeMultiplier ?? DEFAULT_LEVEL_SIZE_MULTIPLIER;
    this.level0FileLimit = opts.level0FileLimit ?? DEFAULT_LEVEL0_FILE_LIMIT;
    this.maxLevels = opts.maxLevels ?? DEFAULT_MAX_LEVELS;
    this.baseSize = opts.baseSize ?? DEFAULT_BASE_SIZE;

    if (this.levelSizeMultiplier <= 1) {
      throw new RangeError(
        `levelSizeMultiplier must be > 1 (got ${this.levelSizeMultiplier})`,
      );
    }
    if (this.level0FileLimit < 1) {
      throw new RangeError(
        `level0FileLimit must be >= 1 (got ${this.level0FileLimit})`,
      );
    }
    if (this.maxLevels < 2) {
      throw new RangeError(`maxLevels must be >= 2 (got ${this.maxLevels})`);
    }
    if (this.baseSize <= 0) {
      throw new RangeError(`baseSize must be > 0 (got ${this.baseSize})`);
    }
  }

  plan(state: CompactionState): readonly CompactionTask[] {
    const tasks: CompactionTask[] = [];

    const segmentsByLevel = groupByLevel(state.segments);

    for (let level = 0; level < this.maxLevels - 1; level++) {
      if (level === 0) {
        const l0 = segmentsByLevel.get(0) ?? [];
        if (l0.length >= this.level0FileLimit) {
          // Take all L0 segments, oldest first. L0 segments overlap
          // each other, so we always include the full set.
          const l0Sorted = [...l0].sort(byOldestFirst);
          const combined = combineRanges(l0Sorted.map((s) => s.keyRange));
          const l1 = segmentsByLevel.get(1) ?? [];
          const overlappingL1 = l1.filter((s) =>
            rangesOverlap(s.keyRange, combined),
          );
          tasks.push({
            inputSegmentIds: [
              ...l0Sorted.map((s) => s.id),
              ...overlappingL1.map((s) => s.id),
            ],
            outputLevel: 1,
            priority: 0,
          });
        }
        continue;
      }

      const stats = state.levels.find((l) => l.level === level);
      const bytesAtLevel = stats?.sizeBytes ?? 0;
      const target = this.targetSize(level);
      if (bytesAtLevel <= target) continue;

      const segs = segmentsByLevel.get(level) ?? [];
      if (segs.length === 0) continue;

      // Pick the oldest segment at this level (round-robin / fairness).
      const pick = [...segs].sort(byOldestFirst)[0]!;
      const next = segmentsByLevel.get(level + 1) ?? [];
      const overlapping = next.filter((s) =>
        rangesOverlap(s.keyRange, pick.keyRange),
      );
      tasks.push({
        inputSegmentIds: [pick.id, ...overlapping.map((s) => s.id)],
        outputLevel: level + 1,
        priority: level,
      });
    }

    // Priority-sorted ascending. Stable in practice because we walk
    // levels in order and Array#sort is stable on V8.
    return tasks.sort((a, b) => a.priority - b.priority);
  }

  /** L_k target = baseSize * multiplier^(k-1) for k >= 1. */
  private targetSize(level: number): number {
    if (level < 1) return 0;
    return this.baseSize * Math.pow(this.levelSizeMultiplier, level - 1);
  }
}

function groupByLevel(
  segments: readonly SegmentMeta[],
): Map<number, SegmentMeta[]> {
  const out = new Map<number, SegmentMeta[]>();
  for (const seg of segments) {
    const arr = out.get(seg.level);
    if (arr) arr.push(seg);
    else out.set(seg.level, [seg]);
  }
  return out;
}

function byOldestFirst(a: SegmentMeta, b: SegmentMeta): number {
  return a.createdAtMs - b.createdAtMs;
}

/**
 * Range overlap on `KeyRange<unknown>`. Library doesn't impose a key
 * codec or comparator (per C5 out-of-scope rules), so we use
 * JavaScript's default `<` / `>` semantics — which works for strings,
 * numbers, and any value with a sane natural ordering. Consumers using
 * exotic key shapes should normalize their ranges before populating
 * `SegmentMeta.keyRange`.
 *
 * `null` lo means unbounded below; `null` hi means unbounded above.
 */
export function rangesOverlap(
  a: KeyRange<unknown>,
  b: KeyRange<unknown>,
): boolean {
  // a is entirely below b iff a.hi != null && b.lo != null && a.hi <= b.lo
  if (
    a.hi !== null &&
    b.lo !== null &&
    (a.hi as never) <= (b.lo as never)
  ) {
    return false;
  }
  if (
    b.hi !== null &&
    a.lo !== null &&
    (b.hi as never) <= (a.lo as never)
  ) {
    return false;
  }
  return true;
}

/**
 * Combine multiple ranges into the smallest range covering all of them.
 * Used to compute the "combined key range" of an L0 batch when finding
 * overlapping L1 segments.
 */
export function combineRanges(
  ranges: readonly KeyRange<unknown>[],
): KeyRange<unknown> {
  if (ranges.length === 0) return { lo: null, hi: null };
  let lo: unknown | null = ranges[0]!.lo;
  let hi: unknown | null = ranges[0]!.hi;
  for (let i = 1; i < ranges.length; i++) {
    const r = ranges[i]!;
    // Combined lo: null on either side wins (unbounded below); else
    // take the smaller of the two.
    if (r.lo === null) {
      lo = null;
    } else if (lo !== null && (r.lo as never) < (lo as never)) {
      lo = r.lo;
    }
    // Combined hi: null on either side wins (unbounded above); else
    // take the larger of the two.
    if (r.hi === null) {
      hi = null;
    } else if (hi !== null && (r.hi as never) > (hi as never)) {
      hi = r.hi;
    }
  }
  return { lo, hi };
}
