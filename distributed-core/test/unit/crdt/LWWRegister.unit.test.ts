/**
 * Unit tests for `LWWRegister` — last-writer-wins single-value register.
 *
 * Pure; no external deps.
 *
 * Covers:
 *   - get(): null before any set
 *   - set(): stores value, respects provided timestamp
 *   - set(): local monotonicity — bumps ts when provided ts is not strictly higher
 *   - merge(): higher-ts remote wins, lower-ts remote loses, idempotent
 *   - beats() static: ts ordering, node tiebreak, full tie returns false
 *   - mergeStates() static: (ts, node) ordering + value tiebreak on full tie
 *   - encode / decode: roundtrip and error path
 */

import { LWWRegister } from '../../../src/crdt/LWWRegister';

describe('LWWRegister', () => {
  // ─── get / set ──────────────────────────────────────────────────────

  it('get() returns null before any set', () => {
    const r = new LWWRegister<string>('n1');
    expect(r.get()).toBeNull();
  });

  it('set() stores the value and get() returns it', () => {
    const r = new LWWRegister<string>('n1');
    r.set('hello', 1000);
    expect(r.get()).toBe('hello');
  });

  it('set() with a higher timestamp replaces the current value', () => {
    const r = new LWWRegister<number>('n1');
    r.set(1, 1000);
    r.set(2, 2000);
    expect(r.get()).toBe(2);
  });

  it('set() bumps ts when the provided ts is not higher than current', () => {
    const r = new LWWRegister<string>('n1');
    r.set('first', 1000);
    r.set('second', 500);    // lower ts → bumped to ts+1=1001
    expect(r.get()).toBe('second');
    expect(r.state().ts).toBeGreaterThan(1000);
  });

  it('value() is an alias for get()', () => {
    const r = new LWWRegister<number>('n1');
    r.set(42, 1);
    expect(r.value()).toBe(r.get());
  });

  // ─── merge ──────────────────────────────────────────────────────────

  it('merge() returns true and adopts remote when remote ts is higher', () => {
    const local = new LWWRegister<string>('n1');
    local.set('old', 1000);
    const changed = local.merge({ v: 'new', ts: 2000, node: 'n2' });
    expect(changed).toBe(true);
    expect(local.get()).toBe('new');
  });

  it('merge() returns false and keeps local when local ts is higher', () => {
    const local = new LWWRegister<string>('n1');
    local.set('local', 2000);
    const changed = local.merge({ v: 'stale', ts: 1000, node: 'n2' });
    expect(changed).toBe(false);
    expect(local.get()).toBe('local');
  });

  it('merge() is idempotent — merging the same state twice is a no-op', () => {
    const r = new LWWRegister<number>('n1');
    r.set(5, 100);
    r.merge({ v: 10, ts: 200, node: 'n2' });
    const changed = r.merge({ v: 10, ts: 200, node: 'n2' });
    expect(changed).toBe(false);
    expect(r.get()).toBe(10);
  });

  // ─── beats() static ─────────────────────────────────────────────────

  describe('LWWRegister.beats()', () => {
    it('returns true when ts a > ts b', () => {
      expect(LWWRegister.beats({ v: 1, ts: 200, node: 'n' }, { v: 2, ts: 100, node: 'n' })).toBe(true);
    });

    it('returns false when ts a < ts b', () => {
      expect(LWWRegister.beats({ v: 1, ts: 100, node: 'n' }, { v: 2, ts: 200, node: 'n' })).toBe(false);
    });

    it('tiebreaks by nodeId lex when ts equal', () => {
      expect(LWWRegister.beats({ v: 1, ts: 100, node: 'z' }, { v: 2, ts: 100, node: 'a' })).toBe(true);
      expect(LWWRegister.beats({ v: 1, ts: 100, node: 'a' }, { v: 2, ts: 100, node: 'z' })).toBe(false);
    });

    it('returns false on a full (ts, node) tie', () => {
      expect(LWWRegister.beats({ v: 'x', ts: 100, node: 'n' }, { v: 'y', ts: 100, node: 'n' })).toBe(false);
    });
  });

  // ─── mergeStates() static ────────────────────────────────────────────

  describe('LWWRegister.mergeStates()', () => {
    it('returns the entry with the higher ts', () => {
      const a = { v: 'old', ts: 100, node: 'n1' };
      const b = { v: 'new', ts: 200, node: 'n2' };
      expect(LWWRegister.mergeStates(a, b).v).toBe('new');
      expect(LWWRegister.mergeStates(b, a).v).toBe('new');
    });

    it('uses nodeId tiebreak when ts equal', () => {
      const a = { v: 'a-val', ts: 100, node: 'z' };
      const b = { v: 'b-val', ts: 100, node: 'a' };
      expect(LWWRegister.mergeStates(a, b).node).toBe('z');
    });

    it('uses value tiebreak on full (ts, node) tie', () => {
      const a = { v: 'zzz', ts: 100, node: 'n' };
      const b = { v: 'aaa', ts: 100, node: 'n' };
      // JSON.stringify('zzz') >= JSON.stringify('aaa') → a wins
      expect(LWWRegister.mergeStates(a, b).v).toBe('zzz');
    });
  });

  // ─── encode / decode ────────────────────────────────────────────────

  it('encode/decode roundtrip preserves value, ts, and node', () => {
    const r = new LWWRegister<string>('n1');
    r.set('payload', 12345);
    const decoded = LWWRegister.decode<string>(r.encode());
    expect(decoded.v).toBe('payload');
    expect(decoded.ts).toBe(12345);
    expect(decoded.node).toBe('n1');
  });

  it('decode throws on garbage input', () => {
    expect(() => LWWRegister.decode('garbage')).toThrow();
  });

  // ─── constructor from initial state ─────────────────────────────────

  it('constructor restores state from LWWRegisterState snapshot', () => {
    const orig = new LWWRegister<number>('n1');
    orig.set(99, 5000);
    const r2 = new LWWRegister<number>('n2', orig.state());
    expect(r2.get()).toBe(99);
    expect(r2.state().ts).toBe(5000);
  });
});
