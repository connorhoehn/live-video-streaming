import { CausalContext } from '../../../src/crdt/CausalContext';

/** Deterministic 32-bit PRNG (Mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NODES = ['nA', 'nB', 'nC', 'nD'];

function randomCtx(rng: () => number, maxSeq = 5): CausalContext {
  const ctx = new CausalContext();
  const numNodes = Math.floor(rng() * (NODES.length + 1));
  for (let i = 0; i < numNodes; i++) {
    const node = NODES[Math.floor(rng() * NODES.length)];
    const seq = Math.floor(rng() * maxSeq) + 1;
    ctx.observe(node, seq);
  }
  return ctx;
}

describe('CausalContext', () => {
  describe('basic operations', () => {
    it('starts empty (seqFor returns 0)', () => {
      const ctx = new CausalContext();
      expect(ctx.seqFor('node-a')).toBe(0);
      expect(ctx.toJSON()).toEqual({});
    });

    it('observe advances monotonically', () => {
      const ctx = new CausalContext();
      ctx.observe('a', 3);
      ctx.observe('a', 1); // ignored, lower
      ctx.observe('a', 5);
      expect(ctx.seqFor('a')).toBe(5);
    });

    it('next() allocates a fresh seq', () => {
      const ctx = new CausalContext();
      expect(ctx.next('a')).toBe(1);
      expect(ctx.next('a')).toBe(2);
      expect(ctx.next('b')).toBe(1);
      expect(ctx.next('a')).toBe(3);
    });

    it('covers a dot iff observed seq >= seq', () => {
      const ctx = new CausalContext();
      ctx.observe('a', 5);
      expect(ctx.covers('a', 1)).toBe(true);
      expect(ctx.covers('a', 5)).toBe(true);
      expect(ctx.covers('a', 6)).toBe(false);
      expect(ctx.covers('b', 1)).toBe(false);
    });

    it('toJSON / fromJSON round-trip', () => {
      const ctx = new CausalContext();
      ctx.observe('a', 3);
      ctx.observe('b', 7);
      const json = ctx.toJSON();
      expect(json).toEqual({ a: 3, b: 7 });
      const restored = CausalContext.fromJSON(json);
      expect(restored.equals(ctx)).toBe(true);
    });
  });

  describe('relations', () => {
    it('equals: same dot-set', () => {
      const a = new CausalContext({ x: 1, y: 2 });
      const b = new CausalContext({ x: 1, y: 2 });
      const c = new CausalContext({ x: 1, y: 3 });
      expect(a.equals(b)).toBe(true);
      expect(a.equals(c)).toBe(false);
    });

    it('dominates: strictly happens-after', () => {
      const a = new CausalContext({ x: 2, y: 3 });
      const b = new CausalContext({ x: 1, y: 3 });
      expect(a.dominates(b)).toBe(true);
      expect(b.dominates(a)).toBe(false);
    });

    it('dominates: superset of nodes counts', () => {
      const a = new CausalContext({ x: 1, y: 1 });
      const b = new CausalContext({ x: 1 });
      expect(a.dominates(b)).toBe(true);
      expect(b.dominates(a)).toBe(false);
    });

    it('dominates returns false on equality', () => {
      const a = new CausalContext({ x: 2 });
      const b = new CausalContext({ x: 2 });
      expect(a.dominates(b)).toBe(false);
      expect(b.dominates(a)).toBe(false);
    });

    it('concurrent: neither dominates AND not equal', () => {
      const a = new CausalContext({ x: 2, y: 1 });
      const b = new CausalContext({ x: 1, y: 2 });
      expect(a.concurrent(b)).toBe(true);
      expect(b.concurrent(a)).toBe(true);
    });

    it('concurrent is false when one dominates', () => {
      const a = new CausalContext({ x: 2 });
      const b = new CausalContext({ x: 1 });
      expect(a.concurrent(b)).toBe(false);
      expect(b.concurrent(a)).toBe(false);
    });

    it('concurrent is false when equal', () => {
      const a = new CausalContext({ x: 2 });
      const b = new CausalContext({ x: 2 });
      expect(a.concurrent(b)).toBe(false);
    });
  });

  describe('merge', () => {
    it('merge produces context that dominates (or equals) both', () => {
      const a = new CausalContext({ x: 2, y: 1 });
      const b = new CausalContext({ x: 1, y: 2 });
      const m = CausalContext.merge(a, b);
      expect(m.toJSON()).toEqual({ x: 2, y: 2 });
      // m strictly dominates both a and b
      expect(m.dominates(a)).toBe(true);
      expect(m.dominates(b)).toBe(true);
    });

    it('merge of equals stays equal', () => {
      const a = new CausalContext({ x: 1 });
      const b = new CausalContext({ x: 1 });
      const m = CausalContext.merge(a, b);
      expect(m.equals(a)).toBe(true);
    });
  });

  describe('property: dominance/concurrency mutual exclusion', () => {
    it('exactly one of {equals, a-dom-b, b-dom-a, concurrent} holds, over 1000 random pairs', () => {
      const rng = mulberry32(0xC0DE1234);
      for (let i = 0; i < 1000; i++) {
        const a = randomCtx(rng);
        const b = randomCtx(rng);
        const eq = a.equals(b);
        const adb = a.dominates(b);
        const bda = b.dominates(a);
        const con = a.concurrent(b);
        const flags = [eq, adb, bda, con].filter(Boolean).length;
        expect(flags).toBe(1);
        // concurrent symmetry
        expect(a.concurrent(b)).toBe(b.concurrent(a));
        // dominates is anti-symmetric (can't both hold)
        expect(adb && bda).toBe(false);
      }
    });

    it('merge dominates (or equals) both inputs, over 1000 random pairs', () => {
      const rng = mulberry32(0xBEEF);
      for (let i = 0; i < 1000; i++) {
        const a = randomCtx(rng);
        const b = randomCtx(rng);
        const m = CausalContext.merge(a, b);
        // m must cover a and b
        expect(m.dominates(a) || m.equals(a)).toBe(true);
        expect(m.dominates(b) || m.equals(b)).toBe(true);
      }
    });
  });
});
