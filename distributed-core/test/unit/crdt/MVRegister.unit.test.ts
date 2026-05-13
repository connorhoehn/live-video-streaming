/**
 * Unit tests for `MVRegister` — multi-value CRDT register.
 *
 * MVRegister preserves concurrent writes and prunes causally-dominated ones.
 * No external dependencies; all tests use in-memory instances.
 *
 * Covers:
 *   - values(): empty on fresh register, single value after set
 *   - set(): collapses prior entries on the local replica
 *   - merge(): concurrent writes both survive, dominated entries are pruned,
 *              idempotent, returns changed flag
 *   - state(): snapshot shape
 *   - mergeStates(): pure static merge
 *   - encode() / decode(): roundtrip
 */

import { MVRegister } from '../../../src/crdt/MVRegister';
import type { MVRegisterState } from '../../../src/crdt/MVRegister';

// ─── values / set ─────────────────────────────────────────────────────────────

describe('MVRegister values() / set()', () => {
  it('values() is empty on a fresh register', () => {
    const r = new MVRegister<string>('n1');
    expect(r.values()).toEqual([]);
  });

  it('set() stores the value and values() returns it', () => {
    const r = new MVRegister<number>('n1');
    r.set(42);
    expect(r.values()).toEqual([42]);
  });

  it('set() replaces the previous value on the local replica', () => {
    const r = new MVRegister<string>('n1');
    r.set('first');
    r.set('second');
    expect(r.values()).toEqual(['second']);
  });

  it('value() is an alias for values()', () => {
    const r = new MVRegister<string>('n1');
    r.set('hello');
    expect(r.value()).toEqual(r.values());
  });
});

// ─── merge ────────────────────────────────────────────────────────────────────

describe('MVRegister.merge()', () => {
  it('sequential write dominates — only the later value survives', () => {
    const n1 = new MVRegister<string>('n1');
    n1.set('v1');
    const snapshot = n1.state(); // capture after v1

    n1.set('v2'); // n1 now has v2
    // Merging the old snapshot (v1) into n1 (v2): v2's context dominates v1's
    n1.merge(snapshot);
    expect(n1.values()).toEqual(['v2']);
  });

  it('concurrent writes both survive after merge', () => {
    const n1 = new MVRegister<string>('n1');
    const n2 = new MVRegister<string>('n2');

    // Both write independently (no prior sync)
    n1.set('from-n1');
    n2.set('from-n2');

    // Merge n2's state into n1
    n1.merge(n2.state());

    const vals = n1.values();
    expect(vals).toHaveLength(2);
    expect(vals).toContain('from-n1');
    expect(vals).toContain('from-n2');
  });

  it('merge is idempotent — merging the same state twice is a no-op', () => {
    const n1 = new MVRegister<string>('n1');
    n1.set('v1');
    const n2 = new MVRegister<string>('n2');
    n2.set('v2');

    n1.merge(n2.state());
    const valsAfterFirst = [...n1.values()].sort();

    n1.merge(n2.state()); // second merge
    const valsAfterSecond = [...n1.values()].sort();

    expect(valsAfterSecond).toEqual(valsAfterFirst);
  });

  it('returns true when the state changed, false when it did not', () => {
    const n1 = new MVRegister<string>('n1');
    n1.set('v1');
    const n2 = new MVRegister<string>('n2');
    n2.set('v2');

    const changed = n1.merge(n2.state());
    expect(changed).toBe(true);

    const noChange = n1.merge(n2.state()); // idempotent
    expect(noChange).toBe(false);
  });

  it('a local set after merge dominates all prior concurrent entries', () => {
    const n1 = new MVRegister<string>('n1');
    const n2 = new MVRegister<string>('n2');
    n1.set('a');
    n2.set('b');
    n1.merge(n2.state()); // concurrent: [a, b]

    n1.set('resolved');
    expect(n1.values()).toEqual(['resolved']);
  });
});

// ─── state ────────────────────────────────────────────────────────────────────

describe('MVRegister.state()', () => {
  it('returns an object with entries array', () => {
    const r = new MVRegister<number>('n1');
    r.set(7);
    const s = r.state();
    expect(Array.isArray(s.entries)).toBe(true);
    expect(s.entries).toHaveLength(1);
  });

  it('snapshot is independent of the register — mutating it does not affect values()', () => {
    const r = new MVRegister<string>('n1');
    r.set('x');
    const snap = r.state();
    snap.entries[0]!.value = 'mutated' as any;
    expect(r.values()).toEqual(['x']);
  });
});

// ─── mergeStates (static) ─────────────────────────────────────────────────────

describe('MVRegister.mergeStates()', () => {
  it('produces a state that contains the winner of concurrent writes', () => {
    const n1 = new MVRegister<string>('n1');
    const n2 = new MVRegister<string>('n2');
    n1.set('a');
    n2.set('b');

    const merged = MVRegister.mergeStates(n1.state(), n2.state());
    const values = merged.entries.map((e) => e.value);
    expect(values).toContain('a');
    expect(values).toContain('b');
  });

  it('empty state merged with a non-empty state yields the non-empty one', () => {
    const empty: MVRegisterState<string> = { entries: [] };
    const n1 = new MVRegister<string>('n1');
    n1.set('hello');
    const result = MVRegister.mergeStates(empty, n1.state());
    expect(result.entries.map((e) => e.value)).toContain('hello');
  });
});

// ─── encode / decode ──────────────────────────────────────────────────────────

describe('MVRegister encode() / decode()', () => {
  it('roundtrips the register state through encode → decode', () => {
    const r = new MVRegister<string>('n1');
    r.set('payload');
    const encoded = r.encode();
    const decoded = MVRegister.decode<string>(encoded);
    const values = decoded.entries.map((e) => e.value);
    expect(values).toContain('payload');
  });

  it('decode throws on garbage input', () => {
    expect(() => MVRegister.decode('not-an-envelope')).toThrow();
  });
});
