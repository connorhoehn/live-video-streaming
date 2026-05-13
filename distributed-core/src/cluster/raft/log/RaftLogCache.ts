import type { RaftLogEntry } from '../types';

/**
 * Bounded LRU-style cache for recently accessed Raft log entries.
 *
 * Uses a simple Map-based approach where the oldest entries (by insertion
 * order) are evicted when the cache exceeds `maxSize`. Map iteration order
 * in ES2015+ is insertion order, which gives us free LRU-ish eviction as
 * long as we re-insert on access (we skip that for simplicity; the cache
 * is primarily a write-through buffer for the common append-then-read
 * pattern, so FIFO eviction is sufficient).
 */
export class RaftLogCache {
  private cache: Map<number, RaftLogEntry>;

  constructor(private maxSize: number = 1000) {
    this.cache = new Map();
  }

  get(index: number): RaftLogEntry | undefined {
    return this.cache.get(index);
  }

  put(entry: RaftLogEntry): void {
    // If already present, delete first so re-insertion moves it to the end
    // of the Map iteration order (most recently used).
    if (this.cache.has(entry.index)) {
      this.cache.delete(entry.index);
    }

    this.cache.set(entry.index, entry);
    this.evict();
  }

  /**
   * Remove all cached entries with index >= `fromIndex`.
   */
  invalidateFrom(fromIndex: number): void {
    for (const key of [...this.cache.keys()]) {
      if (key >= fromIndex) {
        this.cache.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }

  /**
   * Evict oldest entries (earliest in insertion order) until size <= maxSize.
   */
  private evict(): void {
    while (this.cache.size > this.maxSize) {
      // Map.keys() iterates in insertion order; first key is the oldest.
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      } else {
        break;
      }
    }
  }
}
