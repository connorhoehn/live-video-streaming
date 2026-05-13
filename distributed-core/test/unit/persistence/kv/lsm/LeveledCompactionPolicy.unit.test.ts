import {
  LeveledCompactionPolicy,
  combineRanges,
  rangesOverlap,
} from '../../../../../src/persistence/kv/lsm/LeveledCompactionPolicy';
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

describe('LeveledCompactionPolicy', () => {
  test('all levels empty: plan returns []', () => {
    const policy = new LeveledCompactionPolicy({});
    expect(policy.plan(state([]))).toEqual([]);
  });

  test('L0 below limit: plan returns []', () => {
    const policy = new LeveledCompactionPolicy({ level0FileLimit: 4 });
    const segments = [
      seg('a', 0, 100, { lo: 'a', hi: 'b' }, 1),
      seg('b', 0, 100, { lo: 'b', hi: 'c' }, 2),
      seg('c', 0, 100, { lo: 'c', hi: 'd' }, 3),
    ];
    expect(policy.plan(state(segments))).toEqual([]);
  });

  test('L0 at limit: returns 1 task at outputLevel 1', () => {
    const policy = new LeveledCompactionPolicy({ level0FileLimit: 4 });
    const segments = [
      seg('a', 0, 100, { lo: 'a', hi: 'd' }, 1),
      seg('b', 0, 100, { lo: 'a', hi: 'd' }, 2),
      seg('c', 0, 100, { lo: 'a', hi: 'd' }, 3),
      seg('d', 0, 100, { lo: 'a', hi: 'd' }, 4),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(1);
    expect(tasks[0].priority).toBe(0);
    // L0 segments included, oldest first
    expect(tasks[0].inputSegmentIds).toEqual(['a', 'b', 'c', 'd']);
  });

  test('L0 task includes overlapping L1 segments in inputSegmentIds', () => {
    const policy = new LeveledCompactionPolicy({
      level0FileLimit: 2,
      baseSize: 1024 * 1024 * 1024, // very large so L1 won't itself trigger
    });
    const segments = [
      seg('l0a', 0, 100, { lo: 'b', hi: 'f' }, 1),
      seg('l0b', 0, 100, { lo: 'c', hi: 'g' }, 2),
      seg('l1-overlap', 1, 100, { lo: 'e', hi: 'h' }, 0),
      seg('l1-disjoint', 1, 100, { lo: 'x', hi: 'z' }, 0),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(1);
    expect(tasks[0].inputSegmentIds).toContain('l0a');
    expect(tasks[0].inputSegmentIds).toContain('l0b');
    expect(tasks[0].inputSegmentIds).toContain('l1-overlap');
    expect(tasks[0].inputSegmentIds).not.toContain('l1-disjoint');
  });

  test('L1 over target: returns 1 task at outputLevel 2 (oldest first)', () => {
    // baseSize tiny so even small L1 sizes blow the target.
    const policy = new LeveledCompactionPolicy({
      level0FileLimit: 100,
      baseSize: 50,
    });
    const segments = [
      seg('l1-newer', 1, 60, { lo: 'a', hi: 'm' }, 200),
      seg('l1-oldest', 1, 60, { lo: 'm', hi: 'z' }, 100),
      seg('l1-mid', 1, 60, { lo: 'c', hi: 'g' }, 150),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(2);
    // Oldest L1 segment is the pick.
    expect(tasks[0].inputSegmentIds[0]).toBe('l1-oldest');
  });

  test('L1 task: input includes overlapping L2 segments', () => {
    const policy = new LeveledCompactionPolicy({
      level0FileLimit: 100,
      baseSize: 50,
    });
    const segments = [
      seg('l1-pick', 1, 100, { lo: 'm', hi: 's' }, 1),
      seg('l2-overlap', 2, 100, { lo: 'p', hi: 'u' }, 0),
      seg('l2-disjoint', 2, 100, { lo: 'a', hi: 'c' }, 0),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(2);
    expect(tasks[0].inputSegmentIds).toEqual(['l1-pick', 'l2-overlap']);
  });

  test('cascading: L0 over limit AND L1 over target -> 2 tasks priority-ordered', () => {
    const policy = new LeveledCompactionPolicy({
      level0FileLimit: 2,
      baseSize: 50,
    });
    const segments = [
      seg('l0a', 0, 100, { lo: 'a', hi: 'b' }, 1),
      seg('l0b', 0, 100, { lo: 'b', hi: 'c' }, 2),
      seg('l1a', 1, 100, { lo: 'p', hi: 'q' }, 10),
      seg('l1b', 1, 100, { lo: 'q', hi: 'r' }, 20),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(2);
    expect(tasks[0].outputLevel).toBe(1); // L0 -> L1 first
    expect(tasks[0].priority).toBe(0);
    expect(tasks[1].outputLevel).toBe(2); // L1 -> L2 second
    expect(tasks[1].priority).toBe(1);
    // Ascending priority order
    expect(tasks[0].priority).toBeLessThan(tasks[1].priority);
  });

  test('pick selection picks segment with oldest createdAtMs', () => {
    const policy = new LeveledCompactionPolicy({
      level0FileLimit: 100,
      baseSize: 50,
    });
    const segments = [
      seg('young', 1, 100, { lo: 'a', hi: 'b' }, 5000),
      seg('oldest', 1, 100, { lo: 'c', hi: 'd' }, 1000),
      seg('mid', 1, 100, { lo: 'e', hi: 'f' }, 3000),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks[0].inputSegmentIds[0]).toBe('oldest');
  });

  test('respects maxLevels: highest level is never the input level', () => {
    const policy = new LeveledCompactionPolicy({
      level0FileLimit: 100,
      baseSize: 50,
      maxLevels: 3, // levels 0, 1, 2 — level 2 is terminal
    });
    // Pile data into the terminal level. Should NOT trigger anything.
    const segments = [
      seg('l2a', 2, 1_000_000, { lo: 'a', hi: 'b' }, 1),
      seg('l2b', 2, 1_000_000, { lo: 'b', hi: 'c' }, 2),
    ];
    expect(policy.plan(state(segments))).toEqual([]);
  });

  test('constructor rejects invalid options', () => {
    expect(() => new LeveledCompactionPolicy({ levelSizeMultiplier: 1 }))
      .toThrow(RangeError);
    expect(() => new LeveledCompactionPolicy({ level0FileLimit: 0 }))
      .toThrow(RangeError);
    expect(() => new LeveledCompactionPolicy({ maxLevels: 1 }))
      .toThrow(RangeError);
    expect(() => new LeveledCompactionPolicy({ baseSize: 0 }))
      .toThrow(RangeError);
  });

  test('default options accept empty constructor arg', () => {
    expect(() => new LeveledCompactionPolicy()).not.toThrow();
  });
});

describe('rangesOverlap', () => {
  test('disjoint ranges do not overlap', () => {
    expect(rangesOverlap({ lo: 'a', hi: 'c' }, { lo: 'd', hi: 'f' })).toBe(
      false,
    );
  });
  test('touching ranges (hi == lo) do not overlap (exclusive hi)', () => {
    expect(rangesOverlap({ lo: 'a', hi: 'c' }, { lo: 'c', hi: 'f' })).toBe(
      false,
    );
  });
  test('overlapping ranges do overlap', () => {
    expect(rangesOverlap({ lo: 'a', hi: 'd' }, { lo: 'c', hi: 'f' })).toBe(
      true,
    );
  });
  test('unbounded lo overlaps everything below', () => {
    expect(rangesOverlap({ lo: null, hi: 'c' }, { lo: 'a', hi: 'b' })).toBe(
      true,
    );
  });
  test('two unbounded ranges always overlap', () => {
    expect(rangesOverlap({ lo: null, hi: null }, { lo: 'a', hi: 'b' })).toBe(
      true,
    );
  });
});

describe('combineRanges', () => {
  test('empty input yields full unbounded range', () => {
    expect(combineRanges([])).toEqual({ lo: null, hi: null });
  });
  test('single range round-trips', () => {
    expect(combineRanges([{ lo: 'a', hi: 'c' }])).toEqual({
      lo: 'a',
      hi: 'c',
    });
  });
  test('combines two disjoint ranges into the spanning range', () => {
    expect(
      combineRanges([
        { lo: 'a', hi: 'c' },
        { lo: 'g', hi: 'k' },
      ]),
    ).toEqual({ lo: 'a', hi: 'k' });
  });
  test('null lo on any input dominates', () => {
    expect(
      combineRanges([
        { lo: 'a', hi: 'c' },
        { lo: null, hi: 'd' },
      ]),
    ).toEqual({ lo: null, hi: 'd' });
  });
  test('null hi on any input dominates', () => {
    expect(
      combineRanges([
        { lo: 'a', hi: 'c' },
        { lo: 'b', hi: null },
      ]),
    ).toEqual({ lo: 'a', hi: null });
  });
});
