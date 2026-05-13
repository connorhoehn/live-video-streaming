import { LWWRegister, LWWRegisterState } from '../../../src/crdt/LWWRegister';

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

function randomState(rng: () => number): LWWRegisterState<string> {
  // Allow "unset" with low probability.
  if (rng() < 0.05) return { v: null, ts: 0, node: '' };
  const ts = Math.floor(rng() * 20) + 1;
  const node = NODES[Math.floor(rng() * NODES.length)];
  const v = `v${Math.floor(rng() * 5)}`;
  return { v, ts, node };
}

function statesEqual<T>(a: LWWRegisterState<T>, b: LWWRegisterState<T>): boolean {
  return a.v === b.v && a.ts === b.ts && a.node === b.node;
}

describe('LWWRegister', () => {
  it('latest write wins by timestamp', () => {
    const r = new LWWRegister<string>('n1');
    r.set('first', 100);
    r.set('second', 200);
    expect(r.value()).toBe('second');
  });

  it('higher (ts, node) beats lower on merge', () => {
    const a = new LWWRegister<string>('n1');
    a.set('A', 100);
    const b = new LWWRegister<string>('n2');
    b.set('B', 200);
    a.merge(b.state());
    expect(a.value()).toBe('B');
  });

  it('ties broken by lex-greater nodeId', () => {
    const a: LWWRegisterState<string> = { v: 'A', ts: 5, node: 'nA' };
    const b: LWWRegisterState<string> = { v: 'B', ts: 5, node: 'nB' };
    expect(LWWRegister.beats(b, a)).toBe(true);
    expect(LWWRegister.beats(a, b)).toBe(false);
  });

  it('local set forces monotonic ts even if caller passes lower', () => {
    const r = new LWWRegister<string>('n1');
    r.set('first', 1000);
    r.set('second', 500); // lower wall clock — must still take effect locally
    expect(r.value()).toBe('second');
    // and ts is strictly > previous so subsequent merges respect ordering
    expect(r.state().ts).toBeGreaterThan(1000);
  });

  describe('CRDT laws (1000 random states)', () => {
    it('merge is idempotent', () => {
      const rng = mulberry32(0xDD1);
      for (let i = 0; i < 1000; i++) {
        const s = randomState(rng);
        expect(statesEqual(LWWRegister.mergeStates(s, s), s)).toBe(true);
      }
    });

    it('merge is commutative', () => {
      const rng = mulberry32(0xDD2);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        expect(statesEqual(
          LWWRegister.mergeStates(a, b),
          LWWRegister.mergeStates(b, a),
        )).toBe(true);
      }
    });

    it('merge is associative', () => {
      const rng = mulberry32(0xDD3);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        const c = randomState(rng);
        expect(statesEqual(
          LWWRegister.mergeStates(LWWRegister.mergeStates(a, b), c),
          LWWRegister.mergeStates(a, LWWRegister.mergeStates(b, c)),
        )).toBe(true);
      }
    });
  });
});
