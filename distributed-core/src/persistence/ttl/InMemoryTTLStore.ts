/**
 * In-memory reference impl of `Expirable<K>` (U1 — library-expansion-2).
 *
 * Backed by:
 *   - `Map<K, number>` — key → `expiresAtMs` for O(1) point access on
 *     `getTTL` / `isExpired` / `clearTTL`.
 *   - A sorted array of `{ key, expiresAtMs }` index entries, sorted by
 *     `expiresAtMs` (with insertion-sequence tiebreaker for determinism)
 *     so that `expiredKeys(now)` resolves the cutoff in O(log N) and
 *     yields only the expired prefix.
 *
 * The two structures are kept consistent: `setTTL` upserts both, `clearTTL`
 * removes from both. The index is the source of truth for ordering; the
 * map is the source of truth for "is a TTL set". When `expiredKeys` walks
 * the index, it filters against the map so stale index entries (e.g.,
 * after a `setTTL` that updated the expiry) never escape.
 *
 * No I/O; all operations are synchronous. Naturally serialized by the JS
 * event loop, no external locking required. The `now` injection point
 * exists so callers can test against a virtual clock without monkey-patching
 * `Date.now`.
 */

import type { Expirable, TTLSpec, TTLState } from './Expirable';

export interface InMemoryTTLStoreOptions {
  /**
   * Wall-clock source. Defaults to `Date.now`. Override for tests or for
   * integrating a hybrid logical clock at the consumer boundary.
   */
  now?: () => number;
}

interface IndexEntry<K> {
  readonly key: K;
  readonly expiresAtMs: number;
  /**
   * Monotonically increasing per-store sequence; used as a tiebreaker so
   * the sorted index has a deterministic total order even when many keys
   * share an `expiresAtMs`. Newer entries sort after older entries with
   * the same expiry — this is purely an index-stability detail and does
   * not leak through the public surface.
   */
  readonly seq: number;
}

export class InMemoryTTLStore<K> implements Expirable<K> {
  private readonly nowFn: () => number;
  /** key → expiresAtMs. Source of truth for "is a TTL set on this key". */
  private readonly ttls: Map<K, number> = new Map();
  /** Sorted by (expiresAtMs, seq) ascending. Used for `expiredKeys`. */
  private readonly index: IndexEntry<K>[] = [];
  private nextSeq = 0;

  constructor(opts?: InMemoryTTLStoreOptions) {
    this.nowFn = opts?.now ?? Date.now;
  }

  setTTL(key: K, ttl: TTLSpec): void {
    const expiresAtMs = this.resolveAbsolute(ttl);
    // If a prior TTL exists, drop its index entry first. The map upsert
    // below replaces the value.
    if (this.ttls.has(key)) {
      this.removeIndexEntry(key, this.ttls.get(key) as number);
    }
    this.ttls.set(key, expiresAtMs);
    const entry: IndexEntry<K> = { key, expiresAtMs, seq: this.nextSeq++ };
    const idx = this.lowerBoundIndex(entry.expiresAtMs, entry.seq);
    this.index.splice(idx, 0, entry);
  }

  getTTL(key: K): TTLState | null {
    const expiresAtMs = this.ttls.get(key);
    if (expiresAtMs === undefined) return null;
    return { expiresAtMs };
  }

  clearTTL(key: K): void {
    const expiresAtMs = this.ttls.get(key);
    if (expiresAtMs === undefined) return;
    this.ttls.delete(key);
    this.removeIndexEntry(key, expiresAtMs);
  }

  isExpired(key: K, now?: number): boolean {
    const expiresAtMs = this.ttls.get(key);
    if (expiresAtMs === undefined) return false;
    const cutoff = now ?? this.nowFn();
    return cutoff > expiresAtMs;
  }

  *expiredKeys(now?: number): IterableIterator<K> {
    const cutoff = now ?? this.nowFn();
    // We treat a key as expired iff `now > expiresAtMs` (strict). This
    // matches `isExpired` exactly so the two never disagree at the
    // integer-millisecond boundary. `firstIndexAtOrAfter(cutoff)` returns
    // the first slot whose `expiresAtMs >= cutoff`; everything before
    // that slot has `expiresAtMs < cutoff`, i.e., is strictly expired.
    const cutoffSlot = this.firstIndexAtOrAfter(cutoff);
    for (let i = 0; i < cutoffSlot; i++) {
      const entry = this.index[i]!;
      // Filter against the map to skip any index entry that has been
      // logically replaced (this is defensive — `setTTL` already removes
      // the prior index entry, so this should never trigger in practice).
      const liveExpiry = this.ttls.get(entry.key);
      if (liveExpiry === entry.expiresAtMs) {
        yield entry.key;
      }
    }
  }

  // --- internals -----------------------------------------------------------

  private resolveAbsolute(ttl: TTLSpec): number {
    if (ttl.kind === 'absolute') return ttl.expiresAtMs;
    return this.nowFn() + ttl.ttlMs;
  }

  /**
   * Remove the index entry matching `(key, expiresAtMs)`. Linear scan
   * within the equal-expiry band; the band length is bounded by the
   * number of keys sharing that exact millisecond. Acceptable for the
   * in-memory reference; a persistent impl would use a true sorted index.
   */
  private removeIndexEntry(key: K, expiresAtMs: number): void {
    // Binary-search for the start of the equal-expiry band.
    const start = this.lowerBoundIndex(expiresAtMs, /* seq */ 0);
    for (let i = start; i < this.index.length; i++) {
      const entry = this.index[i]!;
      if (entry.expiresAtMs !== expiresAtMs) break;
      if (entry.key === key) {
        this.index.splice(i, 1);
        return;
      }
    }
  }

  /**
   * Lowest index `i` such that `index[i] >= (expiresAtMs, seq)` under
   * lexicographic order. Used by `setTTL` for ordered insertion.
   */
  private lowerBoundIndex(expiresAtMs: number, seq: number): number {
    let lo = 0;
    let hi = this.index.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const e = this.index[mid]!;
      if (
        e.expiresAtMs < expiresAtMs ||
        (e.expiresAtMs === expiresAtMs && e.seq < seq)
      ) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  /**
   * Lowest index `i` such that `index[i].expiresAtMs >= cutoff`. Used by
   * `expiredKeys` to delimit the strictly-expired prefix. O(log N).
   */
  private firstIndexAtOrAfter(cutoff: number): number {
    let lo = 0;
    let hi = this.index.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.index[mid]!.expiresAtMs < cutoff) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
