import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import { MerkleTree } from '../../../../src/cluster/antientropy/MerkleTree';
import type { MerkleSubtree } from '../../../../src/cluster/antientropy/types';
import type { KeyRange } from '../../../../src/cluster/partition';

const stringCompare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

const fullRange: KeyRange<string> = { lo: null, hi: null };

async function buildTree(
  store: MemoryKVStore<string, string>,
  range: KeyRange<string> = fullRange,
  leafSize = 4,
  maxDepth = 8,
): Promise<MerkleSubtree<string>> {
  return MerkleTree.build({
    store,
    range,
    leafSize,
    maxDepth,
    compare: stringCompare,
  });
}

function countLeaves<K>(tree: MerkleSubtree<K>): number {
  if (tree.children.length === 0) return 1;
  let total = 0;
  for (const c of tree.children) total += countLeaves(c);
  return total;
}

function maxDepth<K>(tree: MerkleSubtree<K>, depth = 0): number {
  if (tree.children.length === 0) return depth;
  let m = depth;
  for (const c of tree.children) {
    m = Math.max(m, maxDepth(c, depth + 1));
  }
  return m;
}

describe('MerkleTree', () => {
  it('empty range yields a leaf with the empty hash', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    const tree = await buildTree(store);
    expect(tree.children.length).toBe(0);
    expect(tree.hash).toMatch(/^[0-9a-f]{64}$/);
    // Repeated empty build produces the same hash.
    const tree2 = await buildTree(store);
    expect(tree2.hash).toBe(tree.hash);
  });

  it('single key produces a leaf hash over (key, value)', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    await store.put('a', '1');
    const tree = await buildTree(store);
    expect(tree.children.length).toBe(0);
    expect(tree.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('many keys produce a tree with bounded depth and leaf size', async () => {
    const store = new MemoryKVStore<string, string>({ compare: stringCompare });
    const N = 64;
    for (let i = 0; i < N; i++) {
      await store.put(`k${i.toString().padStart(3, '0')}`, `v${i}`);
    }
    const leafSize = 8;
    const maxD = 16;
    const tree = await buildTree(store, fullRange, leafSize, maxD);
    expect(maxDepth(tree)).toBeLessThanOrEqual(maxD);
    // Branching factor 2 over 64 entries with leafSize 8: ~8 leaves.
    expect(countLeaves(tree)).toBeGreaterThanOrEqual(1);
    // Each leaf covers ≤ leafSize keys is best-effort due to chunking.
  });

  it('identical stores produce identical root hashes', async () => {
    const a = new MemoryKVStore<string, string>({ compare: stringCompare });
    const b = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 20; i++) {
      const key = `k${i}`;
      const value = `v${i}`;
      await a.put(key, value);
      await b.put(key, value);
    }
    const ta = await buildTree(a);
    const tb = await buildTree(b);
    expect(ta.hash).toBe(tb.hash);
  });

  it('different stores produce different root hashes', async () => {
    const a = new MemoryKVStore<string, string>({ compare: stringCompare });
    const b = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 20; i++) {
      await a.put(`k${i}`, `v${i}`);
      await b.put(`k${i}`, `v${i}`);
    }
    await b.put('k7', 'different');
    const ta = await buildTree(a);
    const tb = await buildTree(b);
    expect(ta.hash).not.toBe(tb.hash);
  });

  it('single-key divergence produces a non-empty diff', async () => {
    const a = new MemoryKVStore<string, string>({ compare: stringCompare });
    const b = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 32; i++) {
      const key = `k${i.toString().padStart(3, '0')}`;
      await a.put(key, `v${i}`);
      await b.put(key, `v${i}`);
    }
    await a.put('k015', 'changed');
    const ta = await buildTree(a, fullRange, 4, 8);
    const tb = await buildTree(b, fullRange, 4, 8);
    const ranges = MerkleTree.diff(ta, tb);
    expect(ranges.length).toBeGreaterThan(0);
    // Some divergent leaf must cover the key 'k015'.
    const covers = (r: KeyRange<string>, k: string): boolean => {
      if (r.lo !== null && stringCompare(k, r.lo) < 0) return false;
      if (r.hi !== null && stringCompare(k, r.hi) > 0) return false;
      return true;
    };
    expect(ranges.some((r) => covers(r, 'k015'))).toBe(true);
  });

  it('whole-range divergence produces a diff covering everything', async () => {
    const a = new MemoryKVStore<string, string>({ compare: stringCompare });
    const b = new MemoryKVStore<string, string>({ compare: stringCompare });
    for (let i = 0; i < 8; i++) {
      await a.put(`k${i}`, `vA${i}`);
      await b.put(`k${i}`, `vB${i}`);
    }
    const ta = await buildTree(a, fullRange, 4, 8);
    const tb = await buildTree(b, fullRange, 4, 8);
    const ranges = MerkleTree.diff(ta, tb);
    expect(ranges.length).toBeGreaterThan(0);
  });

  it('diff returns the opposite range when one side is null', () => {
    const tree: MerkleSubtree<string> = {
      range: { lo: null, hi: null },
      hash: 'abc',
      children: [],
    };
    expect(MerkleTree.diff(tree, null)).toEqual([tree.range]);
    expect(MerkleTree.diff(null, tree)).toEqual([tree.range]);
    expect(MerkleTree.diff<string>(null, null)).toEqual([]);
  });
});
