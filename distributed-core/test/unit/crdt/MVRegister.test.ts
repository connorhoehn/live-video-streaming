import { MVRegister, MVRegisterState, MVRegisterEntry } from '../../../src/crdt/MVRegister';
import { CausalContext } from '../../../src/crdt/CausalContext';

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

function randomEntry(rng: () => number): MVRegisterEntry<string> {
  const ctx: Record<string, number> = {};
  const numNodes = Math.floor(rng() * NODES.length) + 1;
  for (let i = 0; i < numNodes; i++) {
    const node = NODES[Math.floor(rng() * NODES.length)];
    const seq = Math.floor(rng() * 4) + 1;
    ctx[node] = Math.max(ctx[node] ?? 0, seq);
  }
  return { value: `v${Math.floor(rng() * 4)}`, ctx };
}

function randomState(rng: () => number): MVRegisterState<string> {
  const numEntries = Math.floor(rng() * 3) + 1;
  const entries: MVRegisterEntry<string>[] = [];
  for (let i = 0; i < numEntries; i++) entries.push(randomEntry(rng));
  // Pre-prune so the "valid" representation invariant holds: no entry
  // dominates another in the input. This mirrors what live MVRegister
  // states look like in production (the only way to construct one is
  // through `set`/`merge`, both of which prune).
  return MVRegister.mergeStates({ entries }, { entries: [] });
}

function statesEqual<T>(a: MVRegisterState<T>, b: MVRegisterState<T>): boolean {
  if (a.entries.length !== b.entries.length) return false;
  // mergeStates sorts deterministically, so positional compare is fine.
  for (let i = 0; i < a.entries.length; i++) {
    if (a.entries[i].value !== b.entries[i].value) return false;
    if (JSON.stringify(a.entries[i].ctx) !== JSON.stringify(b.entries[i].ctx)) return false;
  }
  return true;
}

describe('MVRegister', () => {
  it('single write produces single value', () => {
    const r = new MVRegister<string>('n1');
    r.set('hello');
    expect(r.values()).toEqual(['hello']);
  });

  it('sequential writes from same replica collapse', () => {
    const r = new MVRegister<string>('n1');
    r.set('a');
    r.set('b');
    r.set('c');
    expect(r.values()).toEqual(['c']);
  });

  it('concurrent writes from different replicas BOTH survive', () => {
    const a = new MVRegister<string>('nA');
    a.set('A');
    const b = new MVRegister<string>('nB');
    b.set('B');
    // Each replica has only seen its own write — they're concurrent.
    a.merge(b.state());
    const vals = new Set(a.values());
    expect(vals.size).toBe(2);
    expect(vals.has('A')).toBe(true);
    expect(vals.has('B')).toBe(true);
  });

  it('a later write that observed both collapses to single value', () => {
    const a = new MVRegister<string>('nA');
    a.set('A');
    const b = new MVRegister<string>('nB');
    b.set('B');
    a.merge(b.state());
    // Now nA has observed both — issuing a fresh write dominates them all.
    a.set('resolved');
    expect(a.values()).toEqual(['resolved']);
  });

  it('a dominating entry causes the dominated one to be dropped on merge', () => {
    const dominated: MVRegisterEntry<string> = { value: 'old', ctx: { x: 1 } };
    const dominator: MVRegisterEntry<string> = { value: 'new', ctx: { x: 2 } };
    const merged = MVRegister.mergeStates(
      { entries: [dominated] },
      { entries: [dominator] },
    );
    expect(merged.entries.length).toBe(1);
    expect(merged.entries[0].value).toBe('new');
  });

  describe('CRDT laws (1000 random states)', () => {
    it('merge is idempotent', () => {
      const rng = mulberry32(0xEE1);
      for (let i = 0; i < 1000; i++) {
        const s = randomState(rng);
        expect(statesEqual(MVRegister.mergeStates(s, s), s)).toBe(true);
      }
    });

    it('merge is commutative', () => {
      const rng = mulberry32(0xEE2);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        expect(statesEqual(
          MVRegister.mergeStates(a, b),
          MVRegister.mergeStates(b, a),
        )).toBe(true);
      }
    });

    it('merge is associative', () => {
      const rng = mulberry32(0xEE3);
      for (let i = 0; i < 1000; i++) {
        const a = randomState(rng);
        const b = randomState(rng);
        const c = randomState(rng);
        expect(statesEqual(
          MVRegister.mergeStates(MVRegister.mergeStates(a, b), c),
          MVRegister.mergeStates(a, MVRegister.mergeStates(b, c)),
        )).toBe(true);
      }
    });
  });
});
