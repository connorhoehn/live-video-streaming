/**
 * SimpleTTLSweeper — a lightweight synchronous TTL sweeper that accepts
 * a generic `TTLStore<K>` interface for tracking and expiring keys.
 *
 * Unlike the full `TTLSweeper` (which is async, metrics-enabled, and
 * works against the `Expirable<K>` interface), this sweeper is:
 *   - Synchronous (no async callbacks)
 *   - Simpler API surface (track / untrack / remove)
 *   - Ideal for consumers that manage their own store and just need
 *     a background sweep loop with an expiration callback
 *
 * The `TTLStore<K>` interface decouples the sweeper from any specific
 * storage implementation — consumers provide their own index.
 */

/**
 * Generic TTL store interface. Consumers implement this to provide
 * the sweeper with access to TTL-tracked keys.
 */
export interface TTLStore<K> {
  /** Return up to `limit` keys that have expired as of `nowMs`. */
  getExpiredKeys(nowMs: number, limit: number): K[];
  /** Begin tracking a key with the given absolute expiry time. */
  track(key: K, expiresAtMs: number): void;
  /** Stop tracking a key (e.g., when it is updated or manually removed). */
  untrack(key: K): void;
  /** Remove the key from the underlying data store. */
  remove(key: K): void;
}

export interface SimpleTTLSweeperOptions {
  /** Sweep interval in milliseconds. Must be > 0. */
  readonly intervalMs: number;
  /** Max keys to process per sweep tick. Default: 1000. */
  readonly batchSize?: number;
}

export class SimpleTTLSweeper<K> {
  private readonly store: TTLStore<K>;
  private readonly onExpire: (key: K) => void;
  private readonly intervalMs: number;
  private readonly batchSize: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    store: TTLStore<K>,
    onExpire: (key: K) => void,
    options: SimpleTTLSweeperOptions,
  ) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
      throw new RangeError(
        `intervalMs must be a positive finite number (got ${options.intervalMs})`,
      );
    }
    if (
      options.batchSize !== undefined &&
      (!Number.isFinite(options.batchSize) || options.batchSize <= 0)
    ) {
      throw new RangeError(
        `batchSize must be a positive finite number (got ${options.batchSize})`,
      );
    }
    this.store = store;
    this.onExpire = onExpire;
    this.intervalMs = options.intervalMs;
    this.batchSize = options.batchSize ?? 1000;
  }

  /** Start the background sweep timer. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      this.sweep();
    }, this.intervalMs);
    // Don't keep the event loop alive solely for TTL polling.
    if (
      this.timer !== null &&
      typeof (this.timer as { unref?: () => void }).unref === 'function'
    ) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  /** Stop the background sweep timer. Idempotent. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Whether the sweeper is currently running. */
  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Force an immediate synchronous sweep. Returns the number of keys expired.
   * Can be called regardless of whether the sweeper is started.
   */
  sweep(): number {
    const nowMs = Date.now();
    const expired = this.store.getExpiredKeys(nowMs, this.batchSize);
    let count = 0;
    for (const key of expired) {
      this.store.untrack(key);
      this.store.remove(key);
      this.onExpire(key);
      count++;
    }
    return count;
  }

  /**
   * Track a key with a TTL. Convenience method that delegates to the store.
   */
  track(key: K, expiresAtMs: number): void {
    this.store.track(key, expiresAtMs);
  }

  /**
   * Untrack a key. Convenience method that delegates to the store.
   */
  untrack(key: K): void {
    this.store.untrack(key);
  }
}
