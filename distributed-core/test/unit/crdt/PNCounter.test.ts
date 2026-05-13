import { PNCounter, PNCounterState } from '../../../src/crdt/PNCounter';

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

const NODES = ['n0', 'n1', 'n2'];

function randomHalf(rng: () => number): Record<string, number> {
  const out: Record<string, number> = {};
  const numNodes = Math.floor(rng() * (NODES.length + 1));
  for (let i = 0; i < numNodes; i++) {
    const node = NODES[Math.floor(rng() * NODES.length)];
    const v = Math.floor(rng() * 30) + 1;
    out[node] = Math.max(out[node] ?? 0, v);
  }
  return out;
}

function randomState(rng: () => number): PNCounterState {
  return { p: randomHalf(rng), n: randomHalf(rng) };
}

function statesEqual(a: PNCounterState, b: PNCounterState): boolean {
  const halfEq = (x: Record<string, number>, y: Record<string, number>): boolean => {
    const ks = new Set([...Object.keys(x), ...Object.keys(y)]);
    for (const k of ks) if ((x[k] ?? 0) !== (y[k] ?? 0)) return false;
    return true;
  };
  return halfEq(a.p, b.p) && halfEq(a.n, b.n);
}

describe('PNCounter', () => {
  it('increment / decrement / value', () => {
    const c = new PNCounter('n1');
    c.increment(5);
    c.decrement(2);
    expect(c.value()).toBe(3);
  });

  it('merge across replicas', () => {
    const a = new PNCounter('n1');
    a.increment(10);
    a.decrement(2);
    const b = new PNCounter('n2');
    b.increment(7);
    b.decrement(1);
    a.merge(b.state());
    expect(a.value()).toBe(14);
  });

  describe('CRDT laws (1000 random states)', () => {
    it('merge is idempotent', () => {
      const rng = mulberry32(0xAA1);
      for (let i = 0; i < 1000; i++) {
        const s = randomState(rng);
        expect(statesEqual(PNCounter.mergeStates(s, s), s)).toBe(true);
      }
    });

    it('merge is commutative', () => {
      const rng = mulberry32(0xAA2);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        expect(statesEqual(
          PNCounter.mergeStates(a, b),
          PNCounter.mergeStates(b, a),
        )).toBe(true);
      }
    });

    it('merge is associative', () => {
      const rng = mulberry32(0xAA3);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        const c = randomState(rng);
        const left = PNCounter.mergeStates(PNCounter.mergeStates(a, b), c);
        const right = PNCounter.mergeStates(a, PNCounter.mergeStates(b, c));
        expect(statesEqual(left, right)).toBe(true);
      }
    });
  });
});
