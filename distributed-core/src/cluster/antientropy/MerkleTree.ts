/**
 * Merkle tree construction over a {@link KVStore} key range, plus a diff
 * helper for comparing two trees.
 *
 * Hashing is sha256 over the canonical JSON encoding of (sorted key,
 * value) pairs at the leaf level, and over the canonical concatenation of
 * child range+hash pairs at internal nodes. Trees are deterministic — two
 * stores with identical contents produce identical roots.
 */

import { createHash } from 'crypto';
import type { KVStore } from '../../persistence/kv/KVStore';
import type { KeyRange } from '../partition';
import type { MerkleSubtree } from './types';

const EMPTY_LEAF_HASH = createHash('sha256').update('').digest('hex');

interface BuildInternalOpts<K, V> {
  store: KVStore<K, V>;
  range: KeyRange<K>;
  leafSize: number;
  maxDepth: number;
  compare: (a: K, b: K) => number;
}

export class MerkleTree<_K = unknown, _V = unknown> {
  /**
   * Build a Merkle tree over a key range of a KVStore. Leaves cover roughly
   * `leafSize` keys; the tree depth is bounded by `maxDepth`.
   */
  static async build<K, V>(opts: {
    store: KVStore<K, V>;
    range: KeyRange<K>;
    leafSize?: number;
    maxDepth?: number;
    compare: (a: K, b: K) => number;
  }): Promise<MerkleSubtree<K>> {
    const leafSize = opts.leafSize ?? 256;
    const maxDepth = opts.maxDepth ?? 16;

    // Materialize entries in the range. The dominant cost is the scan;
    // tree construction itself is O(n).
    const entries: { key: K; value: V }[] = [];
    for await (const entry of opts.store.scan({
      lo: opts.range.lo ?? null,
      hi: opts.range.hi ?? null,
      loInclusive: true,
      hiInclusive: opts.range.hi === null,
    })) {
      entries.push({ key: entry.key, value: entry.value });
    }
    // KVStore scan is supposed to return ascending; sort defensively to
    // make tree construction comparator-robust.
    entries.sort((a, b) => opts.compare(a.key, b.key));

    return MerkleTree.buildSubtree<K, V>(entries, opts.range, {
      store: opts.store,
      range: opts.range,
      leafSize,
      maxDepth,
      compare: opts.compare,
    }, 0);
  }

  /**
   * Diff two subtrees. Returns the leaf-level ranges where hashes differ.
   * If a side is missing (one tree is null), returns the entire opposite
   * range.
   */
  static diff<K>(
    a: MerkleSubtree<K> | null,
    b: MerkleSubtree<K> | null,
  ): readonly KeyRange<K>[] {
    if (a === null && b === null) return [];
    if (a === null) return [b!.range];
    if (b === null) return [a.range];

    if (a.hash === b.hash) return [];

    const aIsLeaf = a.children.length === 0;
    const bIsLeaf = b.children.length === 0;

    if (aIsLeaf && bIsLeaf) {
      return [a.range];
    }

    // If one side is a leaf and the other is an internal node, the diff
    // is the union of the leaf's range. We surface the wider range so
    // the caller refetches enough data.
    if (aIsLeaf || bIsLeaf) {
      // Pick the union range (effectively the parent range).
      return [aIsLeaf ? b!.range : a.range];
    }

    // Both internal; walk children pairwise. Pair by index since both
    // trees were built with the same `leafSize`/`maxDepth` over the same
    // range — they have the same shape modulo divergence.
    const out: KeyRange<K>[] = [];
    const max = Math.max(a.children.length, b.children.length);
    for (let i = 0; i < max; i++) {
      const ac = a.children[i] ?? null;
      const bc = b.children[i] ?? null;
      out.push(...MerkleTree.diff<K>(ac, bc));
    }
    return out;
  }

  // -- internals -------------------------------------------------------

  private static buildSubtree<K, V>(
    entries: { key: K; value: V }[],
    range: KeyRange<K>,
    opts: BuildInternalOpts<K, V>,
    depth: number,
  ): MerkleSubtree<K> {
    // Empty leaf — no entries in this range.
    if (entries.length === 0) {
      return {
        range,
        hash: EMPTY_LEAF_HASH,
        children: [],
      };
    }

    // Stop subdividing if we're at/under leaf size or at max depth.
    if (entries.length <= opts.leafSize || depth >= opts.maxDepth) {
      return MerkleTree.makeLeaf<K, V>(entries, range);
    }

    // Subdivide. Branching factor 2 — splits keep the tree balanced and
    // make pairwise diff predictable.
    const branchingFactor = 2;
    const chunkSize = Math.ceil(entries.length / branchingFactor);
    const children: MerkleSubtree<K>[] = [];
    for (let i = 0; i < branchingFactor; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, entries.length);
      const chunk = entries.slice(start, end);
      if (chunk.length === 0) continue;

      // Child range bounds: lo of leftmost chunk inherits parent.lo;
      // subsequent chunks use the first key of the chunk as inclusive lo.
      // hi of rightmost chunk inherits parent.hi; earlier chunks use the
      // first key of the next chunk as exclusive hi (represented here as
      // the last-inclusive key — we use the next chunk's first key when
      // available).
      const childLo: K | null = i === 0 ? range.lo : chunk[0]!.key;
      const childHi: K | null =
        i === branchingFactor - 1 || end === entries.length
          ? range.hi
          : entries[end]!.key;
      const childRange: KeyRange<K> = { lo: childLo, hi: childHi };
      children.push(
        MerkleTree.buildSubtree<K, V>(chunk, childRange, opts, depth + 1),
      );
    }

    const hash = MerkleTree.hashInternal(children);
    return { range, hash, children };
  }

  private static makeLeaf<K, V>(
    entries: { key: K; value: V }[],
    range: KeyRange<K>,
  ): MerkleSubtree<K> {
    const canonical = JSON.stringify(entries.map((e) => [e.key, e.value]));
    const hash = createHash('sha256').update(canonical).digest('hex');
    return { range, hash, children: [] };
  }

  private static hashInternal<K>(children: readonly MerkleSubtree<K>[]): string {
    const hasher = createHash('sha256');
    for (const c of children) {
      hasher.update(c.hash);
    }
    return hasher.digest('hex');
  }
}
