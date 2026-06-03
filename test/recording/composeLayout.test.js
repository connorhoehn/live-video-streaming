/**
 * Unit tests for the v3 compose layout primitives.
 *
 *   - layoutFor(N) — including the 3-tile 2-top-1-bottom-centered case
 *   - computePresenceWindows — sweep-line over leg edges
 *   - deriveTimeline — backwards-compat for pre-v3 records
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  layoutFor,
  xstackLayoutToken,
  computePresenceWindows,
  deriveTimeline,
  projectLegs,
  WINDOW_MIN_MS,
} = require('../../src/recording/composeLayout');

describe('layoutFor', () => {
  it('1 tile → single fullscreen cell', () => {
    const l = layoutFor(1);
    assert.deepStrictEqual(l, { cols: 1, rows: 1, cells: [{ c: 0, r: 0 }] });
  });

  it('2 tiles → side by side', () => {
    const l = layoutFor(2);
    assert.strictEqual(l.cols, 2);
    assert.strictEqual(l.rows, 1);
    assert.deepStrictEqual(l.cells, [{ c: 0, r: 0 }, { c: 1, r: 0 }]);
  });

  it('3 tiles → 2 top + 1 bottom centered (no green 4th cell)', () => {
    const l = layoutFor(3);
    assert.strictEqual(l.cols, 2);
    assert.strictEqual(l.rows, 2);
    assert.deepStrictEqual(l.cells, [
      { c: 0,   r: 0 },
      { c: 1,   r: 0 },
      { c: 0.5, r: 1 }, // centered third tile
    ]);
  });

  it('4 tiles → 2×2', () => {
    const l = layoutFor(4);
    assert.strictEqual(l.cols, 2);
    assert.strictEqual(l.rows, 2);
    assert.strictEqual(l.cells.length, 4);
  });

  it('5–6 tiles → 3×2', () => {
    assert.strictEqual(layoutFor(5).cols, 3);
    assert.strictEqual(layoutFor(5).rows, 2);
    assert.strictEqual(layoutFor(6).cols, 3);
    assert.strictEqual(layoutFor(6).rows, 2);
  });

  it('7–9 tiles → 3×3', () => {
    assert.strictEqual(layoutFor(7).cols, 3);
    assert.strictEqual(layoutFor(9).rows, 3);
  });

  it('10+ tiles → 4 cols, ceil(n/4) rows', () => {
    assert.strictEqual(layoutFor(10).cols, 4);
    assert.strictEqual(layoutFor(10).rows, 3);
    assert.strictEqual(layoutFor(16).cols, 4);
    assert.strictEqual(layoutFor(16).rows, 4);
  });

  it('throws on n=0', () => {
    assert.throws(() => layoutFor(0));
  });
});

describe('xstackLayoutToken', () => {
  it('3-tile centered layout produces correct pixel offsets', () => {
    const l = layoutFor(3);
    const token = xstackLayoutToken(l, 640, 360);
    // 2 top tiles + 1 bottom centered at half-tile offset
    assert.strictEqual(token, '0_0|640_0|320_360');
  });

  it('2×2 grid produces standard 4-corner layout', () => {
    const l = layoutFor(4);
    const token = xstackLayoutToken(l, 640, 360);
    assert.strictEqual(token, '0_0|640_0|0_360|640_360');
  });
});

describe('computePresenceWindows', () => {
  it('single leg present whole recording → one window', () => {
    const w = computePresenceWindows(
      [{ legId: 'leg-001', startedAtMs: 0, endedAtMs: 60000 }],
      60000,
    );
    assert.strictEqual(w.length, 1);
    assert.deepStrictEqual(w[0], { startMs: 0, endMs: 60000, activeLegIds: ['leg-001'] });
  });

  it('3-person call where Bob joins at 30s, Carol leaves at 4:00 → 3 windows', () => {
    const legs = [
      { legId: 'leg-alice',  startedAtMs: 0,      endedAtMs: 300000 }, // 0..5:00
      { legId: 'leg-bob',    startedAtMs: 30000,  endedAtMs: 300000 }, // 0:30..5:00
      { legId: 'leg-carol',  startedAtMs: 0,      endedAtMs: 240000 }, // 0..4:00
    ];
    const w = computePresenceWindows(legs, 300000);
    assert.strictEqual(w.length, 3);
    // 0..30s: alice + carol
    assert.deepStrictEqual(w[0], {
      startMs: 0, endMs: 30000,
      activeLegIds: ['leg-alice', 'leg-carol'],
    });
    // 30s..4:00: all three
    assert.deepStrictEqual(w[1], {
      startMs: 30000, endMs: 240000,
      activeLegIds: ['leg-alice', 'leg-bob', 'leg-carol'],
    });
    // 4:00..5:00: alice + bob
    assert.deepStrictEqual(w[2], {
      startMs: 240000, endMs: 300000,
      activeLegIds: ['leg-alice', 'leg-bob'],
    });
  });

  it('drops sub-50ms windows (spawn jitter)', () => {
    const legs = [
      { legId: 'leg-001', startedAtMs: 0,     endedAtMs: 60000 },
      { legId: 'leg-002', startedAtMs: 30000, endedAtMs: 60000 },
      { legId: 'leg-003', startedAtMs: 30020, endedAtMs: 60000 }, // 20ms after leg-002
    ];
    const w = computePresenceWindows(legs, 60000);
    // Should NOT see a [30000, 30020] window — it's collapsed.
    for (const win of w) {
      assert.ok(win.endMs - win.startMs >= WINDOW_MIN_MS, `window ${win.startMs}-${win.endMs} too short`);
    }
  });

  it('drops windows with zero active legs (dead air after last leaver)', () => {
    const legs = [
      { legId: 'leg-001', startedAtMs: 10000, endedAtMs: 20000 },
    ];
    const w = computePresenceWindows(legs, 60000);
    // Only [10s, 20s] active — [0,10s] and [20s,60s] dropped.
    assert.strictEqual(w.length, 1);
    assert.deepStrictEqual(w[0], { startMs: 10000, endMs: 20000, activeLegIds: ['leg-001'] });
  });

  it('empty legs → empty windows', () => {
    assert.deepStrictEqual(computePresenceWindows([], 60000), []);
  });

  it('mid-call leave + late join produces correct boundary set', () => {
    const legs = [
      { legId: 'leg-001', startedAtMs: 0,     endedAtMs: 30000 },
      { legId: 'leg-002', startedAtMs: 45000, endedAtMs: 60000 },
    ];
    const w = computePresenceWindows(legs, 60000);
    // Expect: [0,30] alone, [30,45] empty (dropped), [45,60] alone.
    assert.strictEqual(w.length, 2);
    assert.deepStrictEqual(w[0].activeLegIds, ['leg-001']);
    assert.deepStrictEqual(w[1].activeLegIds, ['leg-002']);
  });
});

describe('deriveTimeline (backwards-compat)', () => {
  it('returns existing timeline unchanged when present', () => {
    const tl = {
      version: 1,
      epochMs: 1717000000000,
      durationMs: 60000,
      participantEvents: [],
      stateEvents: [],
      audioActivity: null,
    };
    const out = deriveTimeline({ timeline: tl });
    assert.strictEqual(out, tl);
  });

  it('synthesizes a degraded timeline from a pre-v3 record', () => {
    const rec = {
      startedAt: '2026-06-03T12:00:00.000Z',
      endedAt:   '2026-06-03T12:05:00.000Z',
      tracks: [
        { legId: 'leg-001', participantId: 'p_a' },
        { legId: 'leg-002', participantId: 'p_b' },
      ],
    };
    const tl = deriveTimeline(rec);
    assert.strictEqual(tl.version, 1);
    assert.strictEqual(tl.durationMs, 300000);
    assert.strictEqual(tl.synthesized, true);
    assert.strictEqual(tl.participantEvents.length, 4); // 2 joined + 2 left
    // All joins synthesized at t=0
    const joins = tl.participantEvents.filter((e) => e.type === 'joined');
    assert.ok(joins.every((j) => j.tsMs === 0));
    // All leaves synthesized at durationMs
    const leaves = tl.participantEvents.filter((e) => e.type === 'left');
    assert.ok(leaves.every((l) => l.tsMs === 300000));
  });

  it('null record → null timeline', () => {
    assert.strictEqual(deriveTimeline(null), null);
  });
});

describe('projectLegs', () => {
  it('projects tracks → leg specs with defaults for pre-v3 records', () => {
    const tracks = [
      { legId: 'leg-001', file: '/a.mp4', participantId: 'p_a', startedAtMs: 0, endedAtMs: 30000 },
      { legId: 'leg-002', file: '/b.mp4', participantId: 'p_b' }, // no v3 fields
    ];
    const legs = projectLegs(tracks, 60000);
    assert.strictEqual(legs.length, 2);
    assert.deepStrictEqual(legs[0], {
      legId: 'leg-001', file: '/a.mp4', participantId: 'p_a',
      startedAtMs: 0, endedAtMs: 30000,
    });
    assert.deepStrictEqual(legs[1], {
      legId: 'leg-002', file: '/b.mp4', participantId: 'p_b',
      startedAtMs: 0, endedAtMs: 60000,
    });
  });
});
