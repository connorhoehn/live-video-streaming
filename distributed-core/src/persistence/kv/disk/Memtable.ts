/**
 * Memtable — sorted in-memory buffer for the LSM tree's write path.
 *
 * Backed by a sorted array with binary-search insertion (matching
 * MemoryKVStore's internal pattern). Tracks approximate byte size
 * incrementally for flush-threshold decisions.
 *
 * Supports tombstones (deletions) as first-class entries so they propagate
 * through compaction to mask older values in lower SSTable levels.
 */

import { TOMBSTONE } from './types';
import type { TOMBSTONE as TombstoneType } from './types';

export interface MemtableEntry<K, V> {
  readonly key: K;
  readonly value: V | TombstoneType;
}

export class Memtable<K, V> {
  private readonly compare: (a: K, b: K) => number;
  private readonly serializeKey: (key: K) => Buffer;
  private readonly serializeValue: (value: V) => Buffer;
  private entries: MemtableEntry<K, V>[] = [];
  private approxBytes = 0;
  private frozen = false;

  constructor(opts: {
    compare: (a: K, b: K) => number;
    serializeKey: (key: K) => Buffer;
    serializeValue: (value: V) => Buffer;
  }) {
    this.compare = opts.compare;
    this.serializeKey = opts.serializeKey;
    this.serializeValue = opts.serializeValue;
  }

  /** Insert or overwrite a key-value pair. */
  put(key: K, value: V): void {
    this.assertNotFrozen();
    this.upsert(key, value);
  }

  /** Insert a tombstone for the given key. */
  delete(key: K): void {
    this.assertNotFrozen();
    this.upsert(key, TOMBSTONE);
  }

  /** Point lookup. Returns the value, TOMBSTONE, or undefined if not present. */
  get(key: K): V | TombstoneType | undefined {
    const idx = this.findIndex(key);
    if (idx < 0) return undefined;
    return this.entries[idx]!.value;
  }

  /** Approximate size in bytes (tracked incrementally). */
  sizeBytes(): number {
    return this.approxBytes;
  }

  /** Number of entries (including tombstones). */
  entryCount(): number {
    return this.entries.length;
  }

  /** Iterate entries in sorted key order. */
  *[Symbol.iterator](): IterableIterator<MemtableEntry<K, V>> {
    yield* this.entries;
  }

  /** Iterate entries in sorted key order (named method). */
  *iterEntries(): IterableIterator<[K, V | TombstoneType]> {
    for (const entry of this.entries) {
      yield [entry.key, entry.value];
    }
  }

  /** Mark as immutable (being flushed to SSTable). */
  freeze(): void {
    this.frozen = true;
  }

  /** Whether this memtable is frozen (immutable). */
  isFrozen(): boolean {
    return this.frozen;
  }

  /** Check if empty. */
  isEmpty(): boolean {
    return this.entries.length === 0;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private upsert(key: K, value: V | TombstoneType): void {
    const idx = this.lowerBound(key);
    const entrySize = this.estimateEntrySize(key, value);

    if (idx < this.entries.length && this.compare(this.entries[idx]!.key, key) === 0) {
      // Overwrite: adjust byte tracking
      const oldSize = this.estimateEntrySize(this.entries[idx]!.key, this.entries[idx]!.value);
      this.approxBytes -= oldSize;
      this.entries[idx] = { key, value };
    } else {
      // Insert at sorted position
      this.entries.splice(idx, 0, { key, value });
    }
    this.approxBytes += entrySize;
  }

  private findIndex(key: K): number {
    const idx = this.lowerBound(key);
    if (idx < this.entries.length && this.compare(this.entries[idx]!.key, key) === 0) {
      return idx;
    }
    return -1;
  }

  private lowerBound(key: K): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compare(this.entries[mid]!.key, key) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private estimateEntrySize(key: K, value: V | TombstoneType): number {
    const keySize = this.serializeKey(key).length;
    const valueSize = value === TOMBSTONE ? 0 : this.serializeValue(value).length;
    // Key bytes + value bytes + overhead (pointers, object shell)
    return keySize + valueSize + 64;
  }

  private assertNotFrozen(): void {
    if (this.frozen) {
      throw new Error('Memtable is frozen (being flushed); cannot mutate');
    }
  }
}
