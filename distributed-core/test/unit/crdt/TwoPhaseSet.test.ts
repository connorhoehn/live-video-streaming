import { TwoPhaseSet, TwoPhaseSetState } from '../../../src/crdt/TwoPhaseSet';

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

const ALPHABET = ['a', 'b', 'c', 'd', 'e'];

function randomState(rng: () => number): TwoPhaseSetState<string> {
  const adds: string[] = [];
  const rems: string[] = [];
  const numAdds = Math.floor(rng() * (ALPHABET.length + 1));
  for (let i = 0; i < numAdds; i++) {
    const e = ALPHABET[Math.floor(rng() * ALPHABET.length)];
    if (!adds.includes(e)) adds.push(e);
  }
  // Removes can only target previously-added elements (matches semantic).
  for (const e of adds) {
    if (rng() < 0.4) rems.push(e);
  }
  return { a: adds, r: rems };
}

function setEq<T>(a: T[], b: T[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

function statesEqual(a: TwoPhaseSetState<string>, b: TwoPhaseSetState<string>): boolean {
  return setEq(a.a, b.a) && setEq(a.r, b.r);
}

describe('TwoPhaseSet', () => {
  it('add then remove → not present', () => {
    const s = new TwoPhaseSet<string>();
    s.add('x');
    expect(s.has('x')).toBe(true);
    s.remove('x');
    expect(s.has('x')).toBe(false);
  });

  it('re-add after remove is a no-op (2P semantics)', () => {
    const s = new TwoPhaseSet<string>();
    s.add('x');
    s.remove('x');
    s.add('x'); // ignored — tombstone wins
    expect(s.has('x')).toBe(false);
  });

  it('remove without prior add is a no-op', () => {
    const s = new TwoPhaseSet<string>();
    s.remove('x');
    expect(s.state().r).toEqual([]);
  });

  it('merge converges across replicas', () => {
    const a = new TwoPhaseSet<string>();
    a.add('x');
    a.add('y');
    const b = new TwoPhaseSet<string>();
    b.add('y');
    b.add('z');
    b.remove('y');
    a.merge(b.state());
    expect(a.has('x')).toBe(true);
    expect(a.has('y')).toBe(false);
    expect(a.has('z')).toBe(true);
  });

  describe('CRDT laws (1000 random states)', () => {
    it('merge is idempotent', () => {
      const rng = mulberry32(0xCC1);
      for (let i = 0; i < 1000; i++) {
        const s = randomState(rng);
        expect(statesEqual(TwoPhaseSet.mergeStates(s, s), s)).toBe(true);
      }
    });

    it('merge is commutative', () => {
      const rng = mulberry32(0xCC2);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        expect(statesEqual(
          TwoPhaseSet.mergeStates(a, b),
          TwoPhaseSet.mergeStates(b, a),
        )).toBe(true);
      }
    });

    it('merge is associative', () => {
      const rng = mulberry32(0xCC3);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        const c = randomState(rng);
        expect(statesEqual(
          TwoPhaseSet.mergeStates(TwoPhaseSet.mergeStates(a, b), c),
          TwoPhaseSet.mergeStates(a, TwoPhaseSet.mergeStates(b, c)),
        )).toBe(true);
      }
    });
  });
});
