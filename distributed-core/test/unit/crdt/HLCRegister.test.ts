import { describe, expect, test } from '@jest/globals';
import { HLCRegister } from '../../../src/crdt/HLCRegister';
import type { HLCTimestamp } from '../../../src/crdt/HybridLogicalClock';

const ts = (l: number, c: number, nodeId: string): HLCTimestamp => ({ l, c, nodeId });

describe('HLCRegister', () => {
  test('starts with null value and null timestamp', () => {
    const r = new HLCRegister<string>();
    expect(r.get()).toBeNull();
    expect(r.state().ts).toBeNull();
  });

  test('set() applies a value with its HLC timestamp', () => {
    const r = new HLCRegister<string>();
    r.set('first', ts(1000, 0, 'a'));
    expect(r.get()).toBe('first');
    expect(r.state().ts).toEqual({ l: 1000, c: 0, nodeId: 'a' });
  });

  test('higher l wins on merge', () => {
    const r = new HLCRegister<string>({ v: 'old', ts: ts(1000, 0, 'a') });
    const changed = r.merge({ v: 'new', ts: ts(2000, 0, 'b') });
    expect(changed).toBe(true);
    expect(r.get()).toBe('new');
  });

  test('same l, higher c wins on merge', () => {
    const r = new HLCRegister<string>({ v: 'old', ts: ts(1000, 5, 'a') });
    const changed = r.merge({ v: 'new', ts: ts(1000, 6, 'a') });
    expect(changed).toBe(true);
    expect(r.get()).toBe('new');
  });

  test('same (l, c), nodeId tiebreak prefers higher nodeId', () => {
    const r = new HLCRegister<string>({ v: 'old', ts: ts(1000, 0, 'aaa') });
    const changed = r.merge({ v: 'new', ts: ts(1000, 0, 'bbb') });
    expect(changed).toBe(true);
    expect(r.get()).toBe('new');
  });

  test('older timestamp is dropped on merge', () => {
    const r = new HLCRegister<string>({ v: 'newer', ts: ts(2000, 0, 'a') });
    const changed = r.merge({ v: 'older', ts: ts(1000, 0, 'a') });
    expect(changed).toBe(false);
    expect(r.get()).toBe('newer');
  });

  test('merge against null state takes the remote value', () => {
    const r = new HLCRegister<string>();
    const changed = r.merge({ v: 'remote', ts: ts(1000, 0, 'a') });
    expect(changed).toBe(true);
    expect(r.get()).toBe('remote');
  });

  test('full (l, c, nodeId) tie resolves deterministically by JSON tiebreak', () => {
    const stateA: { v: string; ts: HLCTimestamp } = { v: 'aaa', ts: ts(1000, 0, 'n') };
    const stateB: { v: string; ts: HLCTimestamp } = { v: 'bbb', ts: ts(1000, 0, 'n') };
    const ra = new HLCRegister<string>(stateA);
    ra.merge(stateB);
    const rb = new HLCRegister<string>(stateB);
    rb.merge(stateA);
    // Commutative: both replicas converge on the same winner.
    expect(ra.get()).toBe(rb.get());
  });

  test('encode + decode round-trips state', () => {
    const r = new HLCRegister<{ x: number }>({ v: { x: 7 }, ts: ts(1234, 5, 'n1') });
    const wire = r.encode();
    const decoded = HLCRegister.decode<{ x: number }>(wire);
    expect(decoded.v).toEqual({ x: 7 });
    expect(decoded.ts).toEqual({ l: 1234, c: 5, nodeId: 'n1' });
  });

  test('local set with equal timestamp goes through the merge tiebreak (commutativity)', () => {
    const t = ts(1000, 0, 'n');
    const r1 = new HLCRegister<string>();
    r1.set('aaa', t);
    r1.set('bbb', t);
    const r2 = new HLCRegister<string>();
    r2.set('bbb', t);
    r2.set('aaa', t);
    // Same final state regardless of write order at identical HLC.
    expect(r1.get()).toBe(r2.get());
  });
});
