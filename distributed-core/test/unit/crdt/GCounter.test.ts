import { GCounter, GCounterState } from '../../../src/crdt/GCounter';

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

const NODES = ['n0', 'n1', 'n2', 'n3'];

function randomState(rng: () => number): GCounterState {
  const out: GCounterState = {};
  const numNodes = Math.floor(rng() * (NODES.length + 1));
  for (let i = 0; i < numNodes; i++) {
    const node = NODES[Math.floor(rng() * NODES.length)];
    const v = Math.floor(rng() * 50) + 1;
    out[node] = Math.max(out[node] ?? 0, v);
  }
  return out;
}

function statesEqual(a: GCounterState, b: GCounterState): boolean {
  const ks = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of ks) {
    if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  }
  return true;
}

describe('GCounter', () => {
  it('increment + value', () => {
    const c = new GCounter('n1');
    expect(c.value()).toBe(0);
    c.increment();
    c.increment(5);
    expect(c.value()).toBe(6);
  });

  it('rejects negative / non-integer increments', () => {
    const c = new GCounter('n1');
    expect(() => c.increment(-1)).toThrow();
    expect(() => c.increment(1.5)).toThrow();
  });

  it('merge takes per-node max', () => {
    const a = new GCounter('n1');
    a.increment(3);
    const b = new GCounter('n2');
    b.increment(7);
    a.merge(b.state());
    expect(a.value()).toBe(10);
  });

  it('merge returns true iff state changed', () => {
    const a = new GCounter('n1');
    a.increment(5);
    expect(a.merge({ n1: 3 })).toBe(false); // lower, no change
    expect(a.merge({ n1: 5 })).toBe(false); // equal
    expect(a.merge({ n1: 9 })).toBe(true);  // higher
  });

  describe('CRDT laws (1000 random states)', () => {
    it('merge is idempotent', () => {
      const rng = mulberry32(0x1111);
      for (let i = 0; i < 1000; i++) {
        const s = randomState(rng);
        const merged = GCounter.mergeStates(s, s);
        expect(statesEqual(merged, s)).toBe(true);
      }
    });

    it('merge is commutative', () => {
      const rng = mulberry32(0x2222);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        expect(statesEqual(
          GCounter.mergeStates(a, b),
          GCounter.mergeStates(b, a),
        )).toBe(true);
      }
    });

    it('merge is associative', () => {
      const rng = mulberry32(0x3333);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        const c = randomState(rng);
        const left = GCounter.mergeStates(GCounter.mergeStates(a, b), c);
        const right = GCounter.mergeStates(a, GCounter.mergeStates(b, c));
        expect(statesEqual(left, right)).toBe(true);
      }
    });
  });
});
