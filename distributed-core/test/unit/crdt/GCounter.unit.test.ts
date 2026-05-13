/**
 * Unit tests for `GCounter` — grow-only counter CRDT.
 *
 * Pure; no external deps.
 *
 * Covers:
 *   - increment(): default (1), custom n, n=0 no-op, invalid n throws RangeError
 *   - value(): sum across all nodes
 *   - merge(): per-node max, changed flag, idempotency, ignores invalid values
 *   - mergeStates(): static pure merge
 *   - encode / decode: roundtrip and error path
 *   - constructor with initial state
 */

import { GCounter } from '../../../src/crdt/GCounter';

describe('GCounter', () => {
  // ─── increment / value ──────────────────────────────────────────────

  it('value() is 0 before any increment', () => {
    expect(new GCounter('n1').value()).toBe(0);
  });

  it('increment() with default (1) increments value by 1', () => {
    const c = new GCounter('n1');
    c.increment();
    expect(c.value()).toBe(1);
  });

  it('increment() with custom n adds n to the local count', () => {
    const c = new GCounter('n1');
    c.increment(5);
    expect(c.value()).toBe(5);
  });

  it('increment(0) is a no-op', () => {
    const c = new GCounter('n1');
    c.increment(0);
    expect(c.value()).toBe(0);
  });

  it('increment() throws RangeError for negative n', () => {
    expect(() => new GCounter('n1').increment(-1)).toThrow(RangeError);
  });

  it('increment() throws RangeError for fractional n', () => {
    expect(() => new GCounter('n1').increment(1.5)).toThrow(RangeError);
  });

  it('increment() throws RangeError for NaN', () => {
    expect(() => new GCounter('n1').increment(NaN)).toThrow(RangeError);
  });

  // ─── merge ──────────────────────────────────────────────────────────

  it('merge() adopts remote per-node counts via pointwise max', () => {
    const a = new GCounter('n1');
    a.increment(3);
    const b = new GCounter('n2');
    b.increment(7);

    a.merge(b.state());
    expect(a.value()).toBe(10); // 3 + 7
  });

  it('merge() returns true when state changed', () => {
    const c = new GCounter('n1');
    const changed = c.merge({ n2: 5 });
    expect(changed).toBe(true);
  });

  it('merge() returns false when nothing changed (idempotent)', () => {
    const c = new GCounter('n1');
    c.merge({ n2: 5 });
    const changed = c.merge({ n2: 5 });
    expect(changed).toBe(false);
  });

  it('merge() keeps the local max if it is already higher', () => {
    const c = new GCounter('n1');
    c.increment(10);
    c.merge({ n1: 2 }); // stale remote — local n1=10 wins
    expect(c.value()).toBe(10);
  });

  it('merge() ignores non-positive and non-finite remote values', () => {
    const c = new GCounter('n1');
    c.increment(3);
    const changed = c.merge({ ghost: 0, bad: -1, nan: NaN });
    expect(changed).toBe(false);
    expect(c.value()).toBe(3);
  });

  // ─── mergeStates (static) ────────────────────────────────────────────

  it('mergeStates() returns the pointwise max across two state objects', () => {
    const merged = GCounter.mergeStates({ n1: 3, n2: 1 }, { n1: 1, n2: 5 });
    expect(merged).toEqual({ n1: 3, n2: 5 });
  });

  it('mergeStates() includes keys from both states', () => {
    const merged = GCounter.mergeStates({ n1: 2 }, { n2: 4 });
    expect(merged.n1).toBe(2);
    expect(merged.n2).toBe(4);
  });

  // ─── constructor from initial state ─────────────────────────────────

  it('constructor with initial state primes the counter', () => {
    const c = new GCounter('n1', { n1: 5, n2: 3 });
    expect(c.value()).toBe(8);
  });

  it('constructor ignores zero and negative values in initial state', () => {
    const c = new GCounter('n1', { n1: 0, n2: -1 });
    expect(c.value()).toBe(0);
  });

  // ─── encode / decode ────────────────────────────────────────────────

  it('encode/decode roundtrip preserves counts', () => {
    const c = new GCounter('n1');
    c.increment(3);
    const decoded = GCounter.decode(c.encode());
    expect(decoded.n1).toBe(3);
  });

  it('decode throws on garbage input', () => {
    expect(() => GCounter.decode('garbage')).toThrow();
  });
});
