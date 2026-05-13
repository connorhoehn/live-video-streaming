/**
 * Unit tests for `HybridLogicalClock`.
 *
 * The `now` parameter makes the clock fully deterministic in tests —
 * no real wall-clock dependency.
 *
 * Covers:
 *   - tick(): monotonic increase, counter rollover on wall-clock advance
 *   - update(): all four counter-selection branches, drift rejection
 *   - compare(): (l, c, nodeId) total ordering
 *   - encode() / decode(): roundtrip and error paths
 *   - state(): exposes internal (l, c) without advancing the clock
 */

import {
  HybridLogicalClock,
  HLCDriftError,
} from '../../../src/crdt/HybridLogicalClock';
import type { HLCTimestamp } from '../../../src/crdt/HybridLogicalClock';

// ─── tick() ──────────────────────────────────────────────────────────────────

describe('HybridLogicalClock.tick()', () => {
  it('initialises with l=0 c=0 and first tick sets l=wall c=0', () => {
    const hlc = new HybridLogicalClock('n1', 60_000, () => 1000);
    const ts = hlc.tick();
    expect(ts.l).toBe(1000);
    expect(ts.c).toBe(0);
    expect(ts.nodeId).toBe('n1');
  });

  it('increments c when wall-clock has not advanced', () => {
    let wall = 1000;
    const hlc = new HybridLogicalClock('n1', 60_000, () => wall);
    hlc.tick(); // l=1000, c=0
    const ts2 = hlc.tick(); // wall still 1000 → c=1
    expect(ts2.l).toBe(1000);
    expect(ts2.c).toBe(1);
  });

  it('resets c to 0 when wall-clock advances past current l', () => {
    let wall = 1000;
    const hlc = new HybridLogicalClock('n1', 60_000, () => wall);
    hlc.tick(); // l=1000, c=0
    hlc.tick(); // l=1000, c=1
    wall = 2000;
    const ts3 = hlc.tick(); // wall=2000 > l=1000 → c=0
    expect(ts3.l).toBe(2000);
    expect(ts3.c).toBe(0);
  });

  it('is strictly monotonically increasing', () => {
    let wall = 1000;
    const hlc = new HybridLogicalClock('n1', 60_000, () => wall);
    let prev = hlc.tick();
    for (let i = 0; i < 10; i++) {
      if (i % 3 === 0) wall += 100;
      const next = hlc.tick();
      expect(HybridLogicalClock.compare(prev, next)).toBe(-1);
      prev = next;
    }
  });
});

// ─── update() ────────────────────────────────────────────────────────────────

describe('HybridLogicalClock.update()', () => {
  it('returns timestamp with nodeId of the local clock', () => {
    const hlc = new HybridLogicalClock('local', 60_000, () => 1000);
    const remote: HLCTimestamp = { l: 900, c: 5, nodeId: 'remote' };
    const merged = hlc.update(remote);
    expect(merged.nodeId).toBe('local');
  });

  it('branch: l\' === l === lr → picks max(c, cr)+1', () => {
    // wall=1000, l=1000 after tick; remote.l=1000
    const hlc = new HybridLogicalClock('n1', 60_000, () => 1000);
    hlc.tick(); // l=1000, c=0
    const remote: HLCTimestamp = { l: 1000, c: 5, nodeId: 'n2' };
    const merged = hlc.update(remote);
    expect(merged.l).toBe(1000);
    expect(merged.c).toBe(6); // max(0, 5)+1
  });

  it('branch: l\' === l > lr → c = c+1', () => {
    // wall=2000 > remote.l=1000 → l'=2000=l
    let wall = 2000;
    const hlc = new HybridLogicalClock('n1', 60_000, () => wall);
    hlc.tick(); // l=2000, c=0
    const remote: HLCTimestamp = { l: 1000, c: 99, nodeId: 'n2' };
    const merged = hlc.update(remote);
    expect(merged.l).toBe(2000);
    expect(merged.c).toBe(1); // c+1 = 0+1
  });

  it('branch: l\' === lr > l,wall → c = cr+1', () => {
    // Start clock at wall=100; remote.l=5000 (within drift window of 60s)
    const hlc = new HybridLogicalClock('n1', 60_000, () => 100);
    hlc.tick(); // l=100, c=0
    const remote: HLCTimestamp = { l: 5000, c: 3, nodeId: 'n2' };
    const merged = hlc.update(remote);
    expect(merged.l).toBe(5000);
    expect(merged.c).toBe(4); // cr+1
  });

  it('throws HLCDriftError when remote is too far in the future', () => {
    const hlc = new HybridLogicalClock('n1', 1000, () => 0);
    const remote: HLCTimestamp = { l: 2000, c: 0, nodeId: 'n2' }; // 2000ms > 1000ms drift
    expect(() => hlc.update(remote)).toThrow(HLCDriftError);
  });

  it('HLCDriftError carries remote, localNow, maxClockDriftMs', () => {
    const hlc = new HybridLogicalClock('n1', 500, () => 0);
    const remote: HLCTimestamp = { l: 1000, c: 0, nodeId: 'n2' };
    let err: HLCDriftError | null = null;
    try {
      hlc.update(remote);
    } catch (e) {
      err = e as HLCDriftError;
    }
    expect(err).not.toBeNull();
    expect(err!.remote).toBe(remote);
    expect(err!.localNow).toBe(0);
    expect(err!.maxClockDriftMs).toBe(500);
  });
});

// ─── compare() ───────────────────────────────────────────────────────────────

describe('HybridLogicalClock.compare()', () => {
  const ts = (l: number, c: number, nodeId = 'n') => ({ l, c, nodeId });

  it('orders by l first', () => {
    expect(HybridLogicalClock.compare(ts(1, 5), ts(2, 0))).toBe(-1);
    expect(HybridLogicalClock.compare(ts(2, 0), ts(1, 5))).toBe(1);
  });

  it('orders by c when l is equal', () => {
    expect(HybridLogicalClock.compare(ts(1, 0), ts(1, 1))).toBe(-1);
    expect(HybridLogicalClock.compare(ts(1, 2), ts(1, 1))).toBe(1);
  });

  it('orders by nodeId when (l, c) are equal', () => {
    expect(HybridLogicalClock.compare(ts(1, 0, 'a'), ts(1, 0, 'b'))).toBe(-1);
    expect(HybridLogicalClock.compare(ts(1, 0, 'b'), ts(1, 0, 'a'))).toBe(1);
  });

  it('returns 0 for identical timestamps', () => {
    expect(HybridLogicalClock.compare(ts(1, 2, 'x'), ts(1, 2, 'x'))).toBe(0);
  });
});

// ─── encode() / decode() ──────────────────────────────────────────────────────

describe('HybridLogicalClock encode / decode', () => {
  it('roundtrips through encode → decode', () => {
    const original: HLCTimestamp = { l: 1234567890, c: 42, nodeId: 'node-abc' };
    const encoded = HybridLogicalClock.encode(original);
    const decoded = HybridLogicalClock.decode(encoded);
    expect(decoded).toEqual(original);
  });

  it('encode produces <l>:<c>:<nodeId> format', () => {
    const ts: HLCTimestamp = { l: 100, c: 5, nodeId: 'n1' };
    expect(HybridLogicalClock.encode(ts)).toBe('100:5:n1');
  });

  it('decode throws on string with no colons', () => {
    expect(() => HybridLogicalClock.decode('nocolons')).toThrow();
  });

  it('decode throws on string with only one colon', () => {
    expect(() => HybridLogicalClock.decode('100:5')).toThrow();
  });

  it('decode throws on empty nodeId', () => {
    expect(() => HybridLogicalClock.decode('100:5:')).toThrow('empty nodeId');
  });

  it('decode throws on non-integer l', () => {
    expect(() => HybridLogicalClock.decode('abc:5:n1')).toThrow();
  });
});

// ─── state() ─────────────────────────────────────────────────────────────────

describe('HybridLogicalClock.state()', () => {
  it('returns {l:0, c:0} before any tick', () => {
    const hlc = new HybridLogicalClock('n1', 60_000, () => 1000);
    expect(hlc.state()).toEqual({ l: 0, c: 0 });
  });

  it('reflects internal state after a tick without producing a new event', () => {
    const hlc = new HybridLogicalClock('n1', 60_000, () => 5000);
    hlc.tick();
    expect(hlc.state()).toEqual({ l: 5000, c: 0 });
    // calling state() again does not advance the clock
    expect(hlc.state()).toEqual({ l: 5000, c: 0 });
  });
});
