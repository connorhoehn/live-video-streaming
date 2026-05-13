import { TimeWindowCompactionPolicy } from '../../../../../src/persistence/kv/lsm/TimeWindowCompactionPolicy';
import type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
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
const HOUR_MS = 60 * 60 * 1000;

describe('TimeWindowCompactionPolicy', () => {
  test('empty state: plan returns []', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    expect(policy.plan(state([]))).toEqual([]);
  });

  test('3 segments in current window, no withinWindowPolicy: no compaction', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    // All three segments share window 5.
    const t = 5 * HOUR_MS;
    const segments = [
      seg('a', 0, 100, ANY_RANGE, t + 100),
      seg('b', 0, 100, ANY_RANGE, t + 200),
      seg('c', 0, 100, ANY_RANGE, t + 300),
    ];
    expect(policy.plan(state(segments))).toEqual([]);
  });

  test('5 segments in older window: 1 task merging all 5', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    const oldT = 1 * HOUR_MS;
    const newT = 5 * HOUR_MS;
    const segments = [
      seg('o0', 0, 100, ANY_RANGE, oldT + 1),
      seg('o1', 0, 100, ANY_RANGE, oldT + 2),
      seg('o2', 0, 100, ANY_RANGE, oldT + 3),
      seg('o3', 0, 100, ANY_RANGE, oldT + 4),
      seg('o4', 0, 100, ANY_RANGE, oldT + 5),
      // Current-window segment to make `oldT` strictly older.
      seg('cur', 0, 100, ANY_RANGE, newT + 1),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(0);
    expect(new Set(tasks[0].inputSegmentIds)).toEqual(
      new Set(['o0', 'o1', 'o2', 'o3', 'o4']),
    );
  });

  test('1 segment in an old window: skipped', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    const segments = [
      seg('lonely', 0, 100, ANY_RANGE, 1 * HOUR_MS + 5),
      seg('cur', 0, 100, ANY_RANGE, 5 * HOUR_MS + 5),
    ];
    expect(policy.plan(state(segments))).toEqual([]);
  });

  test('multiple old windows: 1 task per window, ordered oldest first', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    const segments = [
      // window 1 — 2 segments
      seg('w1a', 0, 100, ANY_RANGE, 1 * HOUR_MS + 1),
      seg('w1b', 0, 100, ANY_RANGE, 1 * HOUR_MS + 2),
      // window 2 — 3 segments
      seg('w2a', 0, 100, ANY_RANGE, 2 * HOUR_MS + 1),
      seg('w2b', 0, 100, ANY_RANGE, 2 * HOUR_MS + 2),
      seg('w2c', 0, 100, ANY_RANGE, 2 * HOUR_MS + 3),
      // window 3 — 2 segments
      seg('w3a', 0, 100, ANY_RANGE, 3 * HOUR_MS + 1),
      seg('w3b', 0, 100, ANY_RANGE, 3 * HOUR_MS + 2),
      // window 5 — current (any count)
      seg('cur', 0, 100, ANY_RANGE, 5 * HOUR_MS + 1),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(3);
    // Ascending priority -> ascending window key -> oldest window first.
    expect(tasks[0].priority).toBeLessThan(tasks[1].priority);
    expect(tasks[1].priority).toBeLessThan(tasks[2].priority);
    expect(new Set(tasks[0].inputSegmentIds)).toEqual(new Set(['w1a', 'w1b']));
    expect(new Set(tasks[1].inputSegmentIds)).toEqual(
      new Set(['w2a', 'w2b', 'w2c']),
    );
    expect(new Set(tasks[2].inputSegmentIds)).toEqual(new Set(['w3a', 'w3b']));
  });

  test('all output levels are 0 (TWCS does not level its output)', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    const segments = [
      // Older-window segments at level 2 — TWCS still emits outputLevel: 0.
      seg('a', 2, 100, ANY_RANGE, 1 * HOUR_MS + 1),
      seg('b', 2, 100, ANY_RANGE, 1 * HOUR_MS + 2),
      seg('cur', 0, 100, ANY_RANGE, 5 * HOUR_MS + 1),
    ];
    const tasks = policy.plan(state(segments));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outputLevel).toBe(0);
  });

  test('custom withinWindowPolicy: invoked with current-window segments only', () => {
    const observed: SegmentMeta[][] = [];
    const mockTask: CompactionTask = {
      inputSegmentIds: ['mock'],
      outputLevel: 0,
      priority: 0,
    };
    const mockPolicy: CompactionPolicy = {
      plan(s: CompactionState): readonly CompactionTask[] {
        observed.push([...s.segments]);
        return [mockTask];
      },
    };

    const policy = new TimeWindowCompactionPolicy({
      windowMs: HOUR_MS,
      withinWindowPolicy: mockPolicy,
    });

    const segments = [
      // Older window (also has 2 segments -> separate older-window task).
      seg('o0', 0, 100, ANY_RANGE, 1 * HOUR_MS + 1),
      seg('o1', 0, 100, ANY_RANGE, 1 * HOUR_MS + 2),
      // Current window
      seg('c0', 0, 100, ANY_RANGE, 5 * HOUR_MS + 1),
      seg('c1', 0, 100, ANY_RANGE, 5 * HOUR_MS + 2),
      seg('c2', 0, 100, ANY_RANGE, 5 * HOUR_MS + 3),
    ];
    const tasks = policy.plan(state(segments));

    // withinWindowPolicy was called with exactly the current-window segments.
    expect(observed).toHaveLength(1);
    expect(observed[0].map((s) => s.id).sort()).toEqual(['c0', 'c1', 'c2']);

    // Plan includes the older-window task PLUS the mock-policy task. Older
    // wins on priority ordering.
    expect(tasks).toHaveLength(2);
    expect(new Set(tasks[0].inputSegmentIds)).toEqual(new Set(['o0', 'o1']));
    expect(tasks[1].inputSegmentIds).toEqual(['mock']);
    expect(tasks[0].priority).toBeLessThan(tasks[1].priority);
  });

  test('only current window has segments, no withinWindowPolicy: no tasks', () => {
    const policy = new TimeWindowCompactionPolicy({ windowMs: HOUR_MS });
    const segments = [
      seg('a', 0, 100, ANY_RANGE, 5 * HOUR_MS + 1),
      seg('b', 0, 100, ANY_RANGE, 5 * HOUR_MS + 2),
    ];
    expect(policy.plan(state(segments))).toEqual([]);
  });

  test('constructor rejects invalid options', () => {
    expect(() => new TimeWindowCompactionPolicy({ windowMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => new TimeWindowCompactionPolicy({ windowMs: -5 })).toThrow(
      RangeError,
    );
    // windowMs is required (no default).
    expect(
      () => new TimeWindowCompactionPolicy(undefined as never),
    ).toThrow();
    expect(
      () => new TimeWindowCompactionPolicy({} as never),
    ).toThrow();
  });
});
