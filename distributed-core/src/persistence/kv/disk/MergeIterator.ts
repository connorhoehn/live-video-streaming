/**
 * MergeIterator — merge-sort across multiple sorted async iterables.
 *
 * Takes N sorted sources (ordered from newest to oldest for conflict
 * resolution) and a comparator. Yields entries in sorted order. When
 * multiple sources contain the same key, the entry from the NEWEST source
 * (lowest index) wins — this is critical for LSM semantics where newer
 * levels shadow older ones.
 *
 * Tombstone handling: the caller receives tombstones and decides whether
 * to suppress them (during compaction of the bottom level) or propagate
 * them (during reads, where a tombstone masks the key).
 */

import { TOMBSTONE } from './types';
import type { TOMBSTONE as TombstoneType } from './types';

export interface MergeEntry<K> {
  key: K;
  value: Buffer | TombstoneType;
  /** Source index (lower = newer). */
  sourceIndex: number;
}

interface HeapEntry<K> {
  key: K;
  value: Buffer | TombstoneType;
  sourceIndex: number;
  iterator: AsyncIterator<{ key: K; value: Buffer | TombstoneType }>;
}

/**
 * Merges N sorted async iterables into a single sorted output.
 * When keys collide, the source with the lowest sourceIndex wins (newest).
 */
export class MergeIterator<K> implements AsyncIterableIterator<MergeEntry<K>> {
  private readonly compare: (a: K, b: K) => number;
  private heap: HeapEntry<K>[] = [];
  private initialized = false;
  private readonly sources: AsyncIterable<{ key: K; value: Buffer | TombstoneType }>[];

  constructor(
    sources: AsyncIterable<{ key: K; value: Buffer | TombstoneType }>[],
    compare: (a: K, b: K) => number,
  ) {
    this.sources = sources;
    this.compare = compare;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<MergeEntry<K>> {
    return this;
  }

  async next(): Promise<IteratorResult<MergeEntry<K>>> {
    if (!this.initialized) {
      await this.init();
      this.initialized = true;
    }

    while (this.heap.length > 0) {
      // Pop the minimum entry from the heap
      const min = this.heapPop()!;
      const result: MergeEntry<K> = {
        key: min.key,
        value: min.value,
        sourceIndex: min.sourceIndex,
      };

      // Advance the source that produced the minimum
      await this.advanceSource(min);

      // Deduplicate: skip entries with the same key from other sources.
      // The entry we already have wins (lowest sourceIndex = newest).
      while (this.heap.length > 0 && this.compare(this.heap[0]!.key, result.key) === 0) {
        const dup = this.heapPop()!;
        // If dup.sourceIndex < result.sourceIndex, dup is newer and should win.
        // But our heap ordering guarantees that on equal keys, lower sourceIndex
        // comes first. So if we encounter a dup, it might be from a newer source.
        // Actually, we already popped the min — min is the winner because the
        // heap comparison breaks ties by sourceIndex (lower = first).
        await this.advanceSource(dup);
      }

      return { done: false, value: result };
    }

    return { done: true, value: undefined };
  }

  async return(): Promise<IteratorResult<MergeEntry<K>>> {
    this.heap = [];
    return { done: true, value: undefined };
  }

  // ---------------------------------------------------------------------------
  // Min-heap operations
  // ---------------------------------------------------------------------------

  private async init(): Promise<void> {
    for (let i = 0; i < this.sources.length; i++) {
      const iter = this.sources[i]![Symbol.asyncIterator]();
      const result = await iter.next();
      if (!result.done) {
        this.heap.push({
          key: result.value.key,
          value: result.value.value,
          sourceIndex: i,
          iterator: iter,
        });
      }
    }
    this.buildHeap();
  }

  private async advanceSource(entry: HeapEntry<K>): Promise<void> {
    const result = await entry.iterator.next();
    if (!result.done) {
      entry.key = result.value.key;
      entry.value = result.value.value;
      this.heapPush(entry);
    }
  }

  private heapCompare(a: HeapEntry<K>, b: HeapEntry<K>): number {
    const cmp = this.compare(a.key, b.key);
    if (cmp !== 0) return cmp;
    // On equal keys, lower sourceIndex (newer) comes first
    return a.sourceIndex - b.sourceIndex;
  }

  private buildHeap(): void {
    for (let i = (this.heap.length >>> 1) - 1; i >= 0; i--) {
      this.siftDown(i);
    }
  }

  private heapPush(entry: HeapEntry<K>): void {
    this.heap.push(entry);
    this.siftUp(this.heap.length - 1);
  }

  private heapPop(): HeapEntry<K> | undefined {
    if (this.heap.length === 0) return undefined;
    const top = this.heap[0]!;
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >>> 1;
      if (this.heapCompare(this.heap[idx]!, this.heap[parent]!) < 0) {
        this.swap(idx, parent);
        idx = parent;
      } else {
        break;
      }
    }
  }

  private siftDown(idx: number): void {
    const n = this.heap.length;
    while (true) {
      let smallest = idx;
      const left = 2 * idx + 1;
      const right = 2 * idx + 2;
      if (left < n && this.heapCompare(this.heap[left]!, this.heap[smallest]!) < 0) {
        smallest = left;
      }
      if (right < n && this.heapCompare(this.heap[right]!, this.heap[smallest]!) < 0) {
        smallest = right;
      }
      if (smallest === idx) break;
      this.swap(idx, smallest);
      idx = smallest;
    }
  }

  private swap(i: number, j: number): void {
    const tmp = this.heap[i]!;
    this.heap[i] = this.heap[j]!;
    this.heap[j] = tmp;
  }
}
