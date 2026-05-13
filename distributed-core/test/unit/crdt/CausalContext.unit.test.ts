/**
 * Unit tests for `CausalContext` — the vector-clock foundation for ORSet/MVRegister.
 *
 * All methods are pure — no external deps, no I/O.
 *
 * Covers:
 *   - seqFor / observe / next / covers: basic dot-tracking
 *   - equals: empty-vs-empty, same, differing size, differing value
 *   - dominates: strict superset, equal (not dominant), subset, disjoint
 *   - concurrent: concurrency detection
 *   - merge (instance + static): pointwise max
 *   - clone: independence
 *   - toJSON / fromJSON: roundtrip, handles null/undefined
 *   - entries: iterates (nodeId, seq) pairs
 */

import { CausalContext } from '../../../src/crdt/CausalContext';

// ─── seqFor / observe / next / covers ────────────────────────────────────────

describe('CausalContext basic dot tracking', () => {
  it('seqFor returns 0 for an unknown node', () => {
    const ctx = new CausalContext();
    expect(ctx.seqFor('n1')).toBe(0);
  });

  it('observe records and returns the new seq', () => {
    const ctx = new CausalContext();
    ctx.observe('n1', 3);
    expect(ctx.seqFor('n1')).toBe(3);
  });

  it('observe is monotone — lower values are ignored', () => {
    const ctx = new CausalContext();
    ctx.observe('n1', 5);
    ctx.observe('n1', 2);
    expect(ctx.seqFor('n1')).toBe(5);
  });

  it('observe ignores seq <= 0', () => {
    const ctx = new CausalContext();
    ctx.observe('n1', 0);
    ctx.observe('n1', -1);
    expect(ctx.seqFor('n1')).toBe(0);
  });

  it('next starts at 1 and increments on successive calls', () => {
    const ctx = new CausalContext();
    expect(ctx.next('n1')).toBe(1);
    expect(ctx.next('n1')).toBe(2);
    expect(ctx.next('n1')).toBe(3);
  });

  it('covers returns true when seqFor(node) >= seq', () => {
    const ctx = new CausalContext();
    ctx.observe('n1', 4);
    expect(ctx.covers('n1', 1)).toBe(true);
    expect(ctx.covers('n1', 4)).toBe(true);
    expect(ctx.covers('n1', 5)).toBe(false);
  });

  it('covers returns false for unknown nodes', () => {
    const ctx = new CausalContext();
    expect(ctx.covers('unknown', 1)).toBe(false);
  });
});

// ─── equals ───────────────────────────────────────────────────────────────────

describe('CausalContext.equals()', () => {
  it('two empty contexts are equal', () => {
    expect(new CausalContext().equals(new CausalContext())).toBe(true);
  });

  it('equal if they have the same (nodeId, seq) pairs', () => {
    const a = new CausalContext();
    a.observe('n1', 3);
    a.observe('n2', 7);
    const b = new CausalContext();
    b.observe('n2', 7);
    b.observe('n1', 3);
    expect(a.equals(b)).toBe(true);
  });

  it('not equal if sizes differ', () => {
    const a = new CausalContext();
    a.observe('n1', 1);
    expect(a.equals(new CausalContext())).toBe(false);
  });

  it('not equal if a seq differs', () => {
    const a = new CausalContext();
    a.observe('n1', 3);
    const b = new CausalContext();
    b.observe('n1', 4);
    expect(a.equals(b)).toBe(false);
  });
});

// ─── dominates ────────────────────────────────────────────────────────────────

describe('CausalContext.dominates()', () => {
  it('strictly dominates when it covers all other dots plus at least one more', () => {
    const sup = new CausalContext();
    sup.observe('n1', 5);
    sup.observe('n2', 2);
    const sub = new CausalContext();
    sub.observe('n1', 3);
    expect(sup.dominates(sub)).toBe(true);
  });

  it('equal contexts do not dominate each other', () => {
    const a = new CausalContext();
    a.observe('n1', 3);
    const b = a.clone();
    expect(a.dominates(b)).toBe(false);
    expect(b.dominates(a)).toBe(false);
  });

  it('a subset does not dominate its superset', () => {
    const big = new CausalContext();
    big.observe('n1', 5);
    const small = new CausalContext();
    small.observe('n1', 3);
    expect(small.dominates(big)).toBe(false);
  });

  it('disjoint contexts do not dominate each other', () => {
    const a = new CausalContext();
    a.observe('n1', 1);
    const b = new CausalContext();
    b.observe('n2', 1);
    expect(a.dominates(b)).toBe(false);
    expect(b.dominates(a)).toBe(false);
  });
});

// ─── concurrent ──────────────────────────────────────────────────────────────

describe('CausalContext.concurrent()', () => {
  it('equal contexts are not concurrent', () => {
    const a = new CausalContext();
    a.observe('n1', 2);
    expect(a.concurrent(a.clone())).toBe(false);
  });

  it('disjoint contexts (neither dominates) are concurrent', () => {
    const a = new CausalContext();
    a.observe('n1', 1);
    const b = new CausalContext();
    b.observe('n2', 1);
    expect(a.concurrent(b)).toBe(true);
  });

  it('causally-ordered contexts are not concurrent', () => {
    const a = new CausalContext();
    a.observe('n1', 1);
    const b = new CausalContext();
    b.observe('n1', 5);
    expect(b.concurrent(a)).toBe(false); // b dominates a
  });
});

// ─── merge (instance + static) ───────────────────────────────────────────────

describe('CausalContext.merge()', () => {
  it('takes pointwise max across all nodes', () => {
    const a = new CausalContext();
    a.observe('n1', 3);
    a.observe('n2', 1);
    const b = new CausalContext();
    b.observe('n1', 1);
    b.observe('n2', 5);
    a.merge(b);
    expect(a.seqFor('n1')).toBe(3);
    expect(a.seqFor('n2')).toBe(5);
  });

  it('static merge leaves both inputs unchanged', () => {
    const a = new CausalContext();
    a.observe('n1', 3);
    const b = new CausalContext();
    b.observe('n2', 7);
    const merged = CausalContext.merge(a, b);
    expect(merged.seqFor('n1')).toBe(3);
    expect(merged.seqFor('n2')).toBe(7);
    expect(a.seqFor('n2')).toBe(0); // a unchanged
    expect(b.seqFor('n1')).toBe(0); // b unchanged
  });
});

// ─── clone ────────────────────────────────────────────────────────────────────

describe('CausalContext.clone()', () => {
  it('produces an equal but independent copy', () => {
    const original = new CausalContext();
    original.observe('n1', 5);
    const copy = original.clone();
    expect(original.equals(copy)).toBe(true);
    // Mutate the copy — original unaffected
    copy.observe('n1', 99);
    expect(original.seqFor('n1')).toBe(5);
  });
});

// ─── toJSON / fromJSON ────────────────────────────────────────────────────────

describe('CausalContext toJSON / fromJSON', () => {
  it('roundtrips through toJSON → fromJSON', () => {
    const ctx = new CausalContext();
    ctx.observe('n1', 3);
    ctx.observe('n2', 7);
    const json = ctx.toJSON();
    const restored = CausalContext.fromJSON(json);
    expect(restored.equals(ctx)).toBe(true);
  });

  it('toJSON omits nodes with seq=0', () => {
    const ctx = new CausalContext();
    const json = ctx.toJSON();
    expect(Object.keys(json)).toHaveLength(0);
  });

  it('fromJSON with null/undefined returns an empty context', () => {
    expect(CausalContext.fromJSON(null).equals(new CausalContext())).toBe(true);
    expect(CausalContext.fromJSON(undefined).equals(new CausalContext())).toBe(true);
  });
});

// ─── entries ─────────────────────────────────────────────────────────────────

describe('CausalContext.entries()', () => {
  it('iterates all (nodeId, seq) pairs with seq > 0', () => {
    const ctx = new CausalContext();
    ctx.observe('a', 2);
    ctx.observe('b', 4);
    const pairs = [...ctx.entries()];
    expect(pairs).toHaveLength(2);
    expect(pairs).toEqual(expect.arrayContaining([['a', 2], ['b', 4]]));
  });

  it('returns an empty iterator for an empty context', () => {
    const ctx = new CausalContext();
    expect([...ctx.entries()]).toHaveLength(0);
  });
});
