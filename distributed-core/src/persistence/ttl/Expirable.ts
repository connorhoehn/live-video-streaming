/**
 * Per-key TTL primitive (U1 — library-expansion-2).
 *
 * The library does NOT enforce eviction; the TTL is stored separately from
 * the value so any KVStore-shaped backing can compose with it. Consumers
 * wire `TTLSweeper` with their own eviction callback that actually removes
 * the value from the underlying store.
 *
 * Design rules (per § U1 of `00-system-context.md` — LAW):
 *   - In-memory reference only. No filesystem.
 *   - Interface is generic over the key type `K`; ordering on TTL is by
 *     `expiresAtMs` (a `number`), so the index is independent of `K`'s
 *     comparator.
 *   - `setTTL` accepts either an absolute `expiresAtMs` or a relative
 *     `ttlMs`; relative is normalised to absolute via `now() + ttlMs` at
 *     call-time.
 *   - `expiredKeys(now)` MUST be O(log N) in the cutoff lookup so a sweep
 *     over a small expired suffix doesn't pay for the whole store.
 *
 * The `Expirable<K>` shape is intentionally narrow: it is the "TTL-half"
 * companion to a real KV (or queue, or whatever) store. A consumer that
 * wants TTL-on-keys composes `Expirable<K>` with their `KVStore<K, V>` —
 * the library provides neither the wiring nor opinion on which.
 */

/** A TTL spec; either a wall-clock instant or a duration from "now". */
export type TTLSpec =
  | { kind: 'absolute'; expiresAtMs: number }
  | { kind: 'relative'; ttlMs: number };

/** Read-only snapshot of a key's current TTL. */
export interface TTLState {
  readonly expiresAtMs: number;
}

/**
 * Per-key TTL state. The TTL is stored separately from the value, so any
 * KVStore-shaped backing can compose with this.
 */
export interface Expirable<K> {
  /** Set TTL (absolute or relative) for a key. Overwrites any prior TTL. */
  setTTL(key: K, ttl: TTLSpec): void;

  /** Get current TTL for a key. Returns null if no TTL set. */
  getTTL(key: K): TTLState | null;

  /** Remove TTL (PERSIST equivalent in Redis). No-op if absent. */
  clearTTL(key: K): void;

  /** Cheap check: is this key expired right now (or at `now`)? */
  isExpired(key: K, now?: number): boolean;

  /**
   * Iterate keys whose TTL has passed `now` (defaults to the store's
   * current `now()`). Used by `TTLSweeper`. Yields keys in ascending
   * `expiresAtMs` order.
   */
  expiredKeys(now?: number): IterableIterator<K>;
}
