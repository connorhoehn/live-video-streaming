/**
 * Dedup-window store (T2 building block / library-expansion-3).
 *
 * Tracks `dedupKey → originalEnvelopeId` with a TTL window. The store is
 * the "seen-set" half of an idempotent producer (T2): a producer asks
 * "have you seen this key in the window?" and either gets the original
 * id (drop, dedupe) or reserves a fresh entry for the new message.
 *
 * Reference impl (`InMemoryDedupStore`) composes the v0.9 U1 TTL primitive
 * (`InMemoryTTLStore`) with a `Map<dedupKey, originalId>` for the value
 * half. Consumers wanting durable / cluster-wide dedup swap in their own
 * `DedupStore` backed by a KVStore + TTL primitive of their choice.
 *
 * Race safety: `putIfAbsent` is atomic in the JS event-loop sense — a
 * single synchronous check-then-set step. Concurrent `send()` calls in
 * the same process can't both successfully reserve the same key; the
 * later caller observes the reservation and short-circuits.
 *
 * Lazy expiry: `get` and `putIfAbsent` consult the TTL store and treat
 * an expired entry as absent (with opportunistic cleanup). A dedicated
 * sweeper is unnecessary for correctness — entries clean up on next
 * touch — but consumers handling many short-lived keys can pair the
 * dedup store with `TTLSweeper` if they want bounded memory.
 */

import { InMemoryTTLStore } from '../../persistence/ttl/InMemoryTTLStore';

/** Result of `DedupStore.putIfAbsent`. */
export type PutIfAbsentResult =
  | { reserved: true }
  | { reserved: false; existingId: string };

/** Dedup-window store contract. */
export interface DedupStore {
  /**
   * Atomic check-then-set. If `dedupKey` is absent or expired, write
   * `(originalId, ttlMs)` and return `{ reserved: true }`. If a live
   * entry exists, return `{ reserved: false, existingId }` without
   * touching state.
   */
  putIfAbsent(
    dedupKey: string,
    originalId: string,
    ttlMs: number,
    nowMs?: number,
  ): PutIfAbsentResult;

  /** Read-only lookup. Returns null when absent or expired. */
  get(dedupKey: string, nowMs?: number): string | null;

  /** Forcibly remove an entry. Used by producers to roll back on enqueue failure. */
  invalidate(dedupKey: string): void;

  /** Number of *live* entries (after lazy expiry). May trigger cleanup. */
  size(nowMs?: number): number;

  /** Drop all entries. */
  clear(): void;
}

/** Options for `InMemoryDedupStore`. */
export interface InMemoryDedupStoreOptions {
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** In-memory reference impl. */
export class InMemoryDedupStore implements DedupStore {
  private readonly values = new Map<string, string>();
  private readonly ttls: InMemoryTTLStore<string>;
  private readonly nowFn: () => number;

  constructor(opts: InMemoryDedupStoreOptions = {}) {
    this.nowFn = opts.now ?? Date.now;
    this.ttls = new InMemoryTTLStore<string>({ now: this.nowFn });
  }

  putIfAbsent(
    dedupKey: string,
    originalId: string,
    ttlMs: number,
    nowMs?: number,
  ): PutIfAbsentResult {
    const existing = this.values.get(dedupKey);
    if (existing !== undefined && !this.ttls.isExpired(dedupKey, nowMs)) {
      return { reserved: false, existingId: existing };
    }
    // Absent or expired — overwrite.
    this.values.set(dedupKey, originalId);
    this.ttls.setTTL(dedupKey, { kind: 'relative', ttlMs });
    return { reserved: true };
  }

  get(dedupKey: string, nowMs?: number): string | null {
    const existing = this.values.get(dedupKey);
    if (existing === undefined) return null;
    if (this.ttls.isExpired(dedupKey, nowMs)) {
      this.values.delete(dedupKey);
      this.ttls.clearTTL(dedupKey);
      return null;
    }
    return existing;
  }

  invalidate(dedupKey: string): void {
    this.values.delete(dedupKey);
    this.ttls.clearTTL(dedupKey);
  }

  size(nowMs?: number): number {
    // Lazy sweep: remove expired entries on size queries so callers see
    // a meaningful count.
    const now = nowMs ?? this.nowFn();
    const expired: string[] = [];
    for (const k of this.ttls.expiredKeys(now)) expired.push(k);
    for (const k of expired) this.invalidate(k);
    return this.values.size;
  }

  clear(): void {
    for (const k of [...this.values.keys()]) {
      this.ttls.clearTTL(k);
    }
    this.values.clear();
  }
}
