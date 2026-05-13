/**
 * Unit tests for PNCounter (Positive-Negative Counter CRDT).
 *
 * Covers:
 * - increment() / decrement() mutations
 * - value() observable (sum(p) - sum(n))
 * - state() round-trip
 * - merge() convergence across replicas
 * - mergeStates() static helper
 * - encode() / decode() serialization
 * - idempotent merges
 * - concurrent increments and decrements
 */

import { PNCounter, PNCounterState } from '../../../src/crdt/PNCounter';

describe('PNCounter', () => {
  describe('constructor', () => {
    it('initializes to 0 when no initial state provided', () => {
      const counter = new PNCounter('node-1');
      expect(counter.value()).toBe(0);
      expect(counter.type).toBe('PNCounter');
    });

    it('restores from provided initial state', () => {
      const initialState: PNCounterState = {
        p: { 'node-1': 5, 'node-2': 3 },
        n: { 'node-1': 2 },
      };
      const counter = new PNCounter('node-1', initialState);
      // value = (5 + 3) - 2 = 6
      expect(counter.value()).toBe(6);
    });
  });

  describe('increment', () => {
    it('increments by 1 by default', () => {
      const counter = new PNCounter('node-1');
      counter.increment();
      expect(counter.value()).toBe(1);
    });

    it('increments by n when specified', () => {
      const counter = new PNCounter('node-1');
      counter.increment(5);
      expect(counter.value()).toBe(5);
    });

    it('accumulates multiple increments', () => {
      const counter = new PNCounter('node-1');
      counter.increment(3);
      counter.increment(7);
      expect(counter.value()).toBe(10);
    });
  });

  describe('decrement', () => {
    it('decrements by 1 by default', () => {
      const counter = new PNCounter('node-1');
      counter.decrement();
      expect(counter.value()).toBe(-1);
    });

    it('decrements by n when specified', () => {
      const counter = new PNCounter('node-1');
      counter.decrement(5);
      expect(counter.value()).toBe(-5);
    });

    it('accumulates multiple decrements', () => {
      const counter = new PNCounter('node-1');
      counter.decrement(3);
      counter.decrement(7);
      expect(counter.value()).toBe(-10);
    });
  });

  describe('increment + decrement', () => {
    it('computes net value as sum(p) - sum(n)', () => {
      const counter = new PNCounter('node-1');
      counter.increment(10);
      counter.decrement(3);
      expect(counter.value()).toBe(7);
      counter.increment(2);
      counter.decrement(4);
      expect(counter.value()).toBe(5); // (10+2) - (3+4) = 5
    });

    it('can go negative and return to positive', () => {
      const counter = new PNCounter('node-1');
      counter.decrement(5);
      expect(counter.value()).toBe(-5);
      counter.increment(8);
      expect(counter.value()).toBe(3);
    });
  });

  describe('state', () => {
    it('returns separate p and n GCounter states', () => {
      const counter = new PNCounter('node-1');
      counter.increment(3);
      counter.decrement(2);
      const state = counter.state();
      expect(state.p['node-1']).toBe(3);
      expect(state.n['node-1']).toBe(2);
    });

    it('omits node entries that have not mutated', () => {
      const counter = new PNCounter('node-1');
      counter.increment(1);
      const state = counter.state();
      expect(state.p['node-1']).toBe(1);
      expect(state.n['node-1']).toBeUndefined();
    });
  });

  describe('merge', () => {
    it('returns false when remote state does not advance local', () => {
      const c1 = new PNCounter('node-1');
      c1.increment(5);
      const c2 = new PNCounter('node-2');
      // c2 has no mutations; merging c2 into c1 is a no-op
      const changed = c1.merge(c2.state());
      expect(changed).toBe(false);
      expect(c1.value()).toBe(5);
    });

    it('returns true and merges when remote state advances local', () => {
      const c1 = new PNCounter('node-1');
      c1.increment(3);
      const c2 = new PNCounter('node-2');
      c2.increment(7);
      const changed = c1.merge(c2.state());
      expect(changed).toBe(true);
      expect(c1.value()).toBe(10); // 3 + 7
    });

    it('converges: both replicas see the same value after symmetric merge', () => {
      const c1 = new PNCounter('node-1');
      c1.increment(4);
      c1.decrement(1);
      const c2 = new PNCounter('node-2');
      c2.increment(10);
      c2.decrement(3);

      c1.merge(c2.state());
      c2.merge(c1.state());

      // Both should converge to (4+10) - (1+3) = 10
      expect(c1.value()).toBe(10);
      expect(c2.value()).toBe(10);
    });

    it('is idempotent: merging the same state twice does not change value', () => {
      const c1 = new PNCounter('node-1');
      c1.increment(5);
      const c2 = new PNCounter('node-2');
      c2.increment(3);

      c1.merge(c2.state());
      const val1 = c1.value();
      c1.merge(c2.state()); // second merge of same state
      expect(c1.value()).toBe(val1);
    });

    it('handles concurrent increments and decrements', () => {
      const c1 = new PNCounter('node-1');
      const c2 = new PNCounter('node-2');
      const c3 = new PNCounter('node-3');

      c1.increment(5);
      c2.increment(10);
      c3.decrement(7);

      // Simulate pairwise gossip
      c1.merge(c2.state());
      c1.merge(c3.state());
      c2.merge(c1.state());
      c2.merge(c3.state());
      c3.merge(c1.state());
      c3.merge(c2.state());

      // All converge to (5+10) - 7 = 8
      expect(c1.value()).toBe(8);
      expect(c2.value()).toBe(8);
      expect(c3.value()).toBe(8);
    });

    it('gracefully handles missing p or n in remote state', () => {
      const c1 = new PNCounter('node-1');
      c1.increment(5);
      // Manually craft a state missing 'n'
      const partial = { p: { 'node-2': 3 }, n: undefined as any };
      const changed = c1.merge(partial);
      expect(changed).toBe(true);
      expect(c1.value()).toBe(8); // 5 + 3
    });
  });

  describe('mergeStates (static)', () => {
    it('merges two PNCounterStates without mutating inputs', () => {
      const s1: PNCounterState = { p: { 'node-1': 3 }, n: { 'node-1': 1 } };
      const s2: PNCounterState = { p: { 'node-2': 5 }, n: { 'node-2': 2 } };
      const merged = PNCounter.mergeStates(s1, s2);

      expect(merged.p['node-1']).toBe(3);
      expect(merged.p['node-2']).toBe(5);
      expect(merged.n['node-1']).toBe(1);
      expect(merged.n['node-2']).toBe(2);

      // originals unchanged
      expect(s1.p['node-2']).toBeUndefined();
      expect(s2.p['node-1']).toBeUndefined();
    });

    it('picks max when same node appears in both states', () => {
      const s1: PNCounterState = { p: { 'node-1': 10 }, n: { 'node-1': 2 } };
      const s2: PNCounterState = { p: { 'node-1': 7 }, n: { 'node-1': 5 } };
      const merged = PNCounter.mergeStates(s1, s2);

      expect(merged.p['node-1']).toBe(10); // max(10, 7)
      expect(merged.n['node-1']).toBe(5); // max(2, 5)
    });
  });

  describe('encode / decode', () => {
    it('round-trips through encode and decode', () => {
      const c1 = new PNCounter('node-1');
      c1.increment(7);
      c1.decrement(3);
      const encoded = c1.encode();
      expect(typeof encoded).toBe('string');

      const decoded = PNCounter.decode(encoded);
      const c2 = new PNCounter('node-2', decoded);
      expect(c2.value()).toBe(4); // 7 - 3
    });

    it('encodes an empty counter', () => {
      const c = new PNCounter('node-1');
      const encoded = c.encode();
      const decoded = PNCounter.decode(encoded);
      const restored = new PNCounter('node-x', decoded);
      expect(restored.value()).toBe(0);
    });

    it('throws on decode with wrong type tag', () => {
      // Craft a fake envelope with wrong type
      const fake = JSON.stringify({ type: 'WrongType', version: 1, body: {} });
      expect(() => PNCounter.decode(fake)).toThrow();
    });

    it('throws on decode with wrong format version', () => {
      const c = new PNCounter('node-1');
      c.increment(1);
      const encoded = c.encode();
      // Tamper with formatVersion
      const obj = JSON.parse(encoded);
      obj.formatVersion = 999;
      const tampered = JSON.stringify(obj);
      expect(() => PNCounter.decode(tampered)).toThrow();
    });
  });

  describe('convergence property', () => {
    it('converges regardless of merge order (commutativity)', () => {
      const s1: PNCounterState = { p: { 'node-1': 5 }, n: { 'node-1': 2 } };
      const s2: PNCounterState = { p: { 'node-2': 3 }, n: { 'node-2': 1 } };
      const s3: PNCounterState = { p: { 'node-3': 7 }, n: { 'node-3': 4 } };

      // Merge in different orders
      const orderA = PNCounter.mergeStates(PNCounter.mergeStates(s1, s2), s3);
      const orderB = PNCounter.mergeStates(PNCounter.mergeStates(s2, s3), s1);
      const orderC = PNCounter.mergeStates(s1, PNCounter.mergeStates(s2, s3));

      const cA = new PNCounter('test', orderA);
      const cB = new PNCounter('test', orderB);
      const cC = new PNCounter('test', orderC);

      expect(cA.value()).toBe(cB.value());
      expect(cB.value()).toBe(cC.value());
    });
  });
});
