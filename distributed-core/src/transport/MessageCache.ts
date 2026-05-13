export interface MessageCacheOptions {
  /** Time-to-live for cached message IDs in milliseconds. Default: 60000 (60s). */
  ttlMs?: number;
  /**
   * Periodic eviction sweep interval in milliseconds. Default: 30_000 (30s).
   * The sweep timer is `unref()`'d so it never keeps the process alive on its
   * own. Pass `0` (or any non-positive value) to disable the periodic sweep
   * entirely — only `has()`/`size()`/`add()`-overflow eviction will run.
   */
  sweepIntervalMs?: number;
  /**
   * Hard cap on the number of entries retained in the cache. Default: 100_000.
   * When `add()` would push the cache past this size, the oldest 10% of
   * entries (by insertion order) are evicted on the spot. Prevents unbounded
   * growth on producer-only paths where reads never fire.
   */
  maxSize?: number;
}

/**
 * Deduplication cache for in-flight messages.
 *
 * Stores recently seen message IDs with a timestamp so that duplicate
 * deliveries (e.g. from gossip fan-out or retries) are discarded before
 * they reach application logic.
 *
 * Eviction sources:
 *   - `has(id)` lazily evicts the single expired entry it inspects.
 *   - `size()` runs a full sweep before returning the count.
 *   - A periodic background sweep (`sweepIntervalMs`, default 30s, `unref()`'d)
 *     evicts expired entries on a schedule so producer-only paths bound their
 *     memory use.
 *   - `add()` enforces a hard `maxSize` cap (default 100k); on overflow the
 *     oldest 10% of entries are evicted before the new entry is inserted.
 *
 * Internally uses a Map<string, number> mapping message ID -> expiry
 * timestamp (absolute ms). Map iteration order is insertion order, which
 * gives us a cheap "oldest-first" eviction without an extra data structure.
 */
export class MessageCache {
  private readonly cache: Map<string, number> = new Map();
  private readonly ttlMs: number;
  private readonly maxSize: number;
  private readonly sweepIntervalMs: number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: MessageCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxSize = options.maxSize ?? 100_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 30_000;

    if (this.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        this.evictExpired();
      }, this.sweepIntervalMs);
      // Don't keep the process alive on the sweep alone.
      this.sweepTimer.unref?.();
    }
  }

  /**
   * Returns true if the message ID is present in the cache and has not
   * yet expired. Lazily removes the entry if it has expired.
   */
  has(messageId: string): boolean {
    const expiry = this.cache.get(messageId);
    if (expiry === undefined) {
      return false;
    }
    if (Date.now() >= expiry) {
      this.cache.delete(messageId);
      return false;
    }
    return true;
  }

  /**
   * Records a message ID in the cache with the configured TTL.
   * If the ID is already present its expiry is refreshed.
   *
   * If insertion would push the cache past `maxSize`, the oldest 10% of
   * entries (Map insertion-order — effectively "oldest first") are evicted
   * before the new entry is inserted. This bounds memory on producer-only
   * paths where neither `has()` nor `size()` ever runs.
   */
  add(messageId: string): void {
    // Refresh-in-place: existing entry stays at its current position. Skip
    // the cap check — we're not growing the cache.
    if (this.cache.has(messageId)) {
      this.cache.set(messageId, Date.now() + this.ttlMs);
      return;
    }
    if (this.cache.size >= this.maxSize) {
      this._evictOldest();
    }
    this.cache.set(messageId, Date.now() + this.ttlMs);
  }

  /**
   * Returns the number of non-expired entries currently tracked.
   * Triggers a full eviction pass so the count is accurate.
   */
  size(): number {
    this.evictExpired();
    return this.cache.size;
  }

  /**
   * Removes all entries from the cache.
   */
  clear(): void {
    this.cache.clear();
  }

  /**
   * Stop the periodic eviction timer. Safe to call multiple times.
   * The cache itself remains usable after `destroy()` — only the timer is
   * torn down. Lazy eviction on `has()` and `size()` continues to work.
   */
  destroy(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Scans the cache and removes all entries whose TTL has passed.
   */
  private evictExpired(): void {
    const now = Date.now();
    for (const [id, expiry] of this.cache) {
      if (now >= expiry) {
        this.cache.delete(id);
      }
    }
  }

  /**
   * Evict the oldest 10% of entries (or at least 1) to make room when the
   * cache hits its hard cap. Map iteration order is insertion order, so
   * iterating from the front gives us oldest-first.
   */
  private _evictOldest(): void {
    const evictCount = Math.max(1, Math.floor(this.cache.size * 0.1));
    let removed = 0;
    for (const id of this.cache.keys()) {
      if (removed >= evictCount) break;
      this.cache.delete(id);
      removed++;
    }
  }
}
