/**
 * Unit tests for `GSet` — grow-only set CRDT.
 *
 * No external deps. All methods are pure.
 *
 * Covers:
 *   - add / has / size / values: basic membership
 *   - merge: union semantics, changed flag, idempotency
 *   - mergeStates: static pure merge
 *   - keyOf: string, number, boolean, null, undefined, object
 *   - encode / decode: roundtrip and error path
 */

import { GSet } from '../../../src/crdt/GSet';

describe('GSet', () => {
  // ─── add / has / size / values ──────────────────────────────────────

  it('has() returns false before add', () => {
    const s = new GSet<string>();
    expect(s.has('x')).toBe(false);
  });

  it('add() makes has() return true', () => {
    const s = new GSet<number>();
    s.add(42);
    expect(s.has(42)).toBe(true);
  });

  it('size() reflects element count', () => {
    const s = new GSet<string>();
    expect(s.size()).toBe(0);
    s.add('a');
    s.add('b');
    expect(s.size()).toBe(2);
  });

  it('add() is idempotent — adding same element twice does not increase size', () => {
    const s = new GSet<string>();
    s.add('dup');
    s.add('dup');
    expect(s.size()).toBe(1);
  });

  it('values() returns a ReadonlySet containing all elements', () => {
    const s = new GSet<string>(['x', 'y', 'z']);
    const v = s.values();
    expect(v.has('x')).toBe(true);
    expect(v.has('y')).toBe(true);
    expect(v.has('z')).toBe(true);
    expect(v.size).toBe(3);
  });

  it('value() is an alias for values()', () => {
    const s = new GSet<number>([1, 2]);
    expect(s.value()).toEqual(s.values());
  });

  it('constructor initializes from an iterable', () => {
    const s = new GSet<number>([10, 20, 30]);
    expect(s.size()).toBe(3);
    expect(s.has(20)).toBe(true);
  });

  // ─── merge ──────────────────────────────────────────────────────────

  it('merge() adds remote elements and returns true when changed', () => {
    const s = new GSet<string>();
    s.add('local');
    const changed = s.merge(['remote1', 'remote2']);
    expect(changed).toBe(true);
    expect(s.has('remote1')).toBe(true);
    expect(s.has('remote2')).toBe(true);
  });

  it('merge() returns false when no new elements are added (idempotent)', () => {
    const s = new GSet<string>();
    s.add('a');
    s.merge(['a']);       // already present
    const changed = s.merge(['a']);
    expect(changed).toBe(false);
  });

  it('merge() with empty array is a no-op', () => {
    const s = new GSet<number>([1]);
    expect(s.merge([])).toBe(false);
    expect(s.size()).toBe(1);
  });

  // ─── mergeStates ────────────────────────────────────────────────────

  it('mergeStates() returns the union of both arrays', () => {
    const result = GSet.mergeStates<number>([1, 2], [2, 3]);
    expect(result).toHaveLength(3);
    expect(result).toContain(1);
    expect(result).toContain(2);
    expect(result).toContain(3);
  });

  // ─── keyOf ──────────────────────────────────────────────────────────

  describe('GSet.keyOf()', () => {
    it('uses s: prefix for strings', () => {
      expect(GSet.keyOf('hello')).toBe('s:hello');
    });

    it('uses p: prefix for numbers', () => {
      expect(GSet.keyOf(42)).toBe('p:42');
    });

    it('uses p: prefix for booleans', () => {
      expect(GSet.keyOf(true)).toBe('p:true');
    });

    it('uses n: for null', () => {
      expect(GSet.keyOf(null)).toBe('n:');
    });

    it('uses u: for undefined', () => {
      expect(GSet.keyOf(undefined)).toBe('u:');
    });

    it('uses j: JSON for objects', () => {
      expect(GSet.keyOf({ a: 1 })).toBe('j:{"a":1}');
    });
  });

  // ─── encode / decode ────────────────────────────────────────────────

  it('encode/decode roundtrip preserves elements', () => {
    const s = new GSet<string>(['hello', 'world']);
    const decoded = GSet.decode<string>(s.encode());
    expect(decoded).toContain('hello');
    expect(decoded).toContain('world');
  });

  it('decode throws on garbage input', () => {
    expect(() => GSet.decode('not-an-envelope')).toThrow();
  });
});
