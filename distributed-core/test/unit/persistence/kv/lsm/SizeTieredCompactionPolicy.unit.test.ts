import { SizeTieredCompactionPolicy } from '../../../../../src/persistence/kv/lsm/SizeTieredCompactionPolicy';
import type {
  CompactionState,
  KeyRange,
  LevelStats,
  SegmentMeta,
} from '../../../../../src/persistence/kv/lsm/CompactionPolicy';

function seg(
  id: string,
  level: number,
  sizeBytes: number,
  range: KeyRange<unknown>,
  createdAtMs: number,
  tombstoneCount = 0,
): SegmentMeta {
  return { id, level, sizeBytes, keyRange: range, createdAtMs, tombstoneCount };
}

function statsFromSegments(segments: readonly SegmentMeta[]): LevelStats[] {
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
  return [...byLevel.values()].sort((a, b) => a.level - b.level);
}

function state(segments: readonly SegmentMeta[]): CompactionState {
  return { segments, levels: statsFromSegments(segments) };
}

const ANY_RANGE: KeyRange<unknown> = { lo: 'a', hi: 'z' };

describe('SizeTieredCompactionPolicy', () => {
  test('empty state: plan returns []', () => {
    const policy = new SizeTieredCompactionPolicy();
    expect(policy.plan(state([]))).toEqual([]);
  });

  test('2 similar-size L0 segments: below bucketLow=4 -> no task', () => {
    const policy = new SizeTieredCompactionPolicy({ bucketLow: 4 });
    const segments = [
      seg('a', 0, 10_000_000, ANY_RANGE, 1),
      seg('b', 0, 10_000_000, ANY_RANGE, 2),
    ];
    expect(policy.plan(state(segments))).toEqual([]);
  });

  test('4 similar-size L0 segments: 1 task merging all 4', () => {
    const policy = new SizeTieredCompactionPolicy({ bucketLow: 4 });
    const segments = [
      seg('a', 0, 10_000_000, ANY_RANGE, 1),
      seg('b', 0, 10_000_000, ANY_RANGE, 2),
      seg('c', 0, 10_000_000, ANY_RANGE, 3),
      seg('d', 0, 10_000_000, ANY_RANGE, 4),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(0);
    expect(new Set(tasks[0].inputSegmentIds)).toEqual(
      new Set(['a', 'b', 'c', 'd']),
    );
  });

  test('8 small + 4 large at L0: 2 buckets, 2 tasks, smaller bucket first', () => {
    // bucketLow=4 so both buckets qualify. tolerance=0.5 -> 1MB-ish bucket
    // and 100MB-ish bucket are far apart and stay separate.
    const policy = new SizeTieredCompactionPolicy({
      bucketLow: 4,
      similarSizeTolerance: 0.5,
    });
    const small: SegmentMeta[] = [];
    for (let i = 0; i < 8; i++) {
      small.push(seg(`s${i}`, 0, 1_000_000, ANY_RANGE, i));
    }
    const large: SegmentMeta[] = [];
    for (let i = 0; i < 4; i++) {
      large.push(seg(`L${i}`, 0, 100_000_000, ANY_RANGE, 100 + i));
    }
    const tasks = policy.plan(state([...small, ...large]));
    expect(tasks).toHaveLength(2);
    // The 4-segment bucket has lower priority (smaller count) and runs first.
    expect(tasks[0].priority).toBe(4);
    expect(tasks[0].inputSegmentIds).toHaveLength(4);
    expect(tasks[1].priority).toBe(8);
    expect(tasks[1].inputSegmentIds).toHaveLength(8);
  });

  test('bucket >= bucketHigh: priority 0 (urgent)', () => {
    const policy = new SizeTieredCompactionPolicy({
      bucketLow: 4,
      bucketHigh: 32,
    });
    const segments: SegmentMeta[] = [];
    for (let i = 0; i < 32; i++) {
      segments.push(seg(`s${i}`, 0, 1_000_000, ANY_RANGE, i));
    }
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].priority).toBe(0);
    expect(tasks[0].inputSegmentIds).toHaveLength(32);
  });

  test('mixed sizes outside tolerance: 1 task per qualifying bucket', () => {
    // tolerance=0.3 -> tighter buckets. 10MB / 50MB / 200MB cluster
    // separately.
    const policy = new SizeTieredCompactionPolicy({
      bucketLow: 3,
      similarSizeTolerance: 0.3,
    });
    const segments: SegmentMeta[] = [
      seg('s0', 0, 10_000_000, ANY_RANGE, 1),
      seg('s1', 0, 10_500_000, ANY_RANGE, 2),
      seg('s2', 0, 11_000_000, ANY_RANGE, 3),
      seg('m0', 0, 50_000_000, ANY_RANGE, 4),
      seg('m1', 0, 51_000_000, ANY_RANGE, 5),
      seg('m2', 0, 52_000_000, ANY_RANGE, 6),
      seg('l0', 0, 200_000_000, ANY_RANGE, 7),
      seg('l1', 0, 205_000_000, ANY_RANGE, 8),
      seg('l2', 0, 210_000_000, ANY_RANGE, 9),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(3);
    for (const t of tasks) {
      expect(t.inputSegmentIds).toHaveLength(3);
    }
  });

  test('singleton bucket below bucketLow: skipped', () => {
    const policy = new SizeTieredCompactionPolicy({
      bucketLow: 4,
      similarSizeTolerance: 0.3,
    });
    const segments: SegmentMeta[] = [
      // 4 segments tightly clustered -> 1 task.
      seg('a', 0, 10_000_000, ANY_RANGE, 1),
      seg('b', 0, 10_500_000, ANY_RANGE, 2),
      seg('c', 0, 11_000_000, ANY_RANGE, 3),
      seg('d', 0, 11_500_000, ANY_RANGE, 4),
      // Stray outlier; alone in its bucket.
      seg('outlier', 0, 1_000_000_000, ANY_RANGE, 5),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].inputSegmentIds).not.toContain('outlier');
  });

  test('output level mirrors input segments level', () => {
    const policy = new SizeTieredCompactionPolicy({ bucketLow: 3 });
    const segments: SegmentMeta[] = [
      seg('a', 0, 10_000_000, ANY_RANGE, 1),
      seg('b', 0, 10_000_000, ANY_RANGE, 2),
      seg('c', 0, 10_000_000, ANY_RANGE, 3),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(0);
  });

  test('priority ordering: urgent (0) before non-urgent buckets', () => {
    const policy = new SizeTieredCompactionPolicy({
      bucketLow: 4,
      bucketHigh: 8,
      similarSizeTolerance: 0.3,
    });
    // 8 small segments -> urgent (priority 0). 4 large segments -> priority 4.
    const segments: SegmentMeta[] = [];
    for (let i = 0; i < 8; i++) {
      segments.push(seg(`s${i}`, 0, 1_000_000, ANY_RANGE, i));
    }
    for (let i = 0; i < 4; i++) {
      segments.push(seg(`L${i}`, 0, 100_000_000, ANY_RANGE, 100 + i));
    }
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(2);
    expect(tasks[0].priority).toBe(0);
    expect(tasks[0].inputSegmentIds).toHaveLength(8);
    expect(tasks[1].priority).toBe(4);
    expect(tasks[1].inputSegmentIds).toHaveLength(4);
  });

  test('constructor rejects invalid options', () => {
    expect(() => new SizeTieredCompactionPolicy({ bucketLow: 1 })).toThrow(
      RangeError,
    );
    expect(
      () => new SizeTieredCompactionPolicy({ bucketLow: 4, bucketHigh: 3 }),
    ).toThrow(RangeError);
    expect(
      () => new SizeTieredCompactionPolicy({ similarSizeTolerance: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new SizeTieredCompactionPolicy({ similarSizeTolerance: 1 }),
    ).toThrow(RangeError);
  });

  test('default options accept empty constructor arg', () => {
    expect(() => new SizeTieredCompactionPolicy()).not.toThrow();
  });
});
