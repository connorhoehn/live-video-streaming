import { GSet, GSetState } from '../../../src/crdt/GSet';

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

const ALPHABET = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

function randomState(rng: () => number): GSetState<string> {
  const n = Math.floor(rng() * ALPHABET.length) + 1;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const e = ALPHABET[Math.floor(rng() * ALPHABET.length)];
    if (!out.includes(e)) out.push(e);
  }
  return out;
}

function statesEqual(a: GSetState<string>, b: GSetState<string>): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

describe('GSet', () => {
  it('add / has / size', () => {
    const s = new GSet<string>();
    s.add('x');
    s.add('y');
    s.add('x'); // dup
    expect(s.size()).toBe(2);
    expect(s.has('x')).toBe(true);
    expect(s.has('z')).toBe(false);
  });

  it('merge unions elements', () => {
    const a = new GSet<string>(['a', 'b']);
    const b = new GSet<string>(['b', 'c']);
    a.merge(b.state());
    expect(new Set(a.state())).toEqual(new Set(['a', 'b', 'c']));
  });

  it('handles object elements via JSON keying', () => {
    const s = new GSet<{ id: number }>();
    s.add({ id: 1 });
    s.add({ id: 1 });
    s.add({ id: 2 });
    expect(s.size()).toBe(2);
  });

  describe('CRDT laws (1000 random states)', () => {
    it('merge is idempotent', () => {
      const rng = mulberry32(0xBB1);
      for (let i = 0; i < 1000; i++) {
        const s = randomState(rng);
        expect(statesEqual(GSet.mergeStates(s, s), s)).toBe(true);
      }
    });

    it('merge is commutative', () => {
      const rng = mulberry32(0xBB2);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        expect(statesEqual(GSet.mergeStates(a, b), GSet.mergeStates(b, a))).toBe(true);
      }
    });

    it('merge is associative', () => {
      const rng = mulberry32(0xBB3);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        const c = randomState(rng);
        expect(statesEqual(
          GSet.mergeStates(GSet.mergeStates(a, b), c),
          GSet.mergeStates(a, GSet.mergeStates(b, c)),
        )).toBe(true);
      }
    });
  });
});
