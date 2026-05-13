/**
 * Background TTL sweeper (U1 — library-expansion-2).
 *
 * Walks `Expirable.expiredKeys()` on an interval and invokes the
 * consumer-supplied `onExpire(key)` callback for each expired key, then
 * `clearTTL`s it on the `Expirable`. The consumer's `onExpire` is where
 * the actual eviction happens — removing the value from the underlying
 * KVStore (or queue, or whatever else the TTL gates).
 *
 * Behaviour rules (per § U1 of `00-system-context.md` — LAW):
 *   - Single in-flight sweep at a time. A second tick that fires while a
 *     sweep is running is a no-op.
 *   - `batchSize` caps work per tick so a sweep over a million keys
 *     doesn't pause the event loop. Remaining keys are picked up on the
 *     next tick.
 *   - `start()` and `stop()` are idempotent.
 *   - `stop()` cancels the next tick and awaits any in-flight sweep, so
 *     after `await sweeper.stop()` the consumer can rely on
 *     "no further `onExpire` callbacks fire".
 *   - `sweep()` forces an immediate sweep regardless of cadence; if a
 *     sweep is already in flight, `sweep()` waits for it and returns its
 *     result.
 *   - Errors from `onExpire` do NOT propagate from `sweep()`/the tick;
 *     instead they're surfaced via `onExpireError` (if supplied). The
 *     key is NOT cleared in that case — a subsequent tick will retry.
 *
 * Metrics: when a `MetricsRegistry` is supplied the sweeper emits:
 *   - counter `ttl.sweep.total`         — sweeps started
 *   - counter `ttl.keys.expired`        — keys for which onExpire ran
 *     successfully (incremented per key)
 *   - histogram `ttl.sweep.duration`    — sweep wall-clock duration in ms
 */

import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';

import type { Expirable } from './Expirable';

export interface TTLSweepResult {
  readonly keysExpired: number;
  readonly durationMs: number;
}

export interface TTLSweeperOptions<K> {
  /** The TTL primitive to sweep. */
  readonly expirable: Expirable<K>;
  /**
   * Consumer's eviction callback. Called once per expired key BEFORE the
   * sweeper invokes `clearTTL`. May return a Promise; the sweeper awaits
   * it. If `onExpire` rejects, the key's TTL is left in place so the next
   * tick retries.
   */
  readonly onExpire: (key: K) => void | Promise<void>;
  /** Tick interval in milliseconds. Must be > 0. */
  readonly intervalMs: number;
  /** Cap per-tick work to avoid pauses on large stores. Default: 1000. */
  readonly batchSize?: number;
  /** Optional metrics. */
  readonly metrics?: MetricsRegistry;
  /**
   * Optional clock injection. Defaults to `Date.now`. Used for the
   * sweep's `now` cutoff and `durationMs` calc.
   */
  readonly now?: () => number;
  /**
   * Optional error sink for `onExpire` failures. The sweeper continues
   * past the error regardless. Default: no-op.
   */
  readonly onExpireError?: (err: unknown, key: K) => void;
}

const DEFAULT_BATCH_SIZE = 1000;

const METRIC_SWEEP_TOTAL = 'ttl.sweep.total';
const METRIC_KEYS_EXPIRED = 'ttl.keys.expired';
const METRIC_SWEEP_DURATION = 'ttl.sweep.duration';

export class TTLSweeper<K> {
  private readonly expirable: Expirable<K>;
  private readonly onExpire: (key: K) => void | Promise<void>;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly metrics?: MetricsRegistry;
  private readonly nowFn: () => number;
  private readonly onExpireError?: (err: unknown, key: K) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopping = false;
  private inFlight: Promise<TTLSweepResult> | null = null;

  constructor(opts: TTLSweeperOptions<K>) {
    if (!Number.isFinite(opts.intervalMs) || opts.intervalMs <= 0) {
      throw new RangeError(
        `intervalMs must be a positive finite number (got ${opts.intervalMs})`,
      );
    }
    if (
      opts.batchSize !== undefined &&
      (!Number.isFinite(opts.batchSize) || opts.batchSize <= 0)
    ) {
      throw new RangeError(
        `batchSize must be a positive finite number (got ${opts.batchSize})`,
      );
    }
    this.expirable = opts.expirable;
    this.onExpire = opts.onExpire;
    this.intervalMs = opts.intervalMs;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.metrics = opts.metrics;
    this.nowFn = opts.now ?? Date.now;
    this.onExpireError = opts.onExpireError;
  }

  /** Idempotent. First tick fires after `intervalMs`. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.scheduleNextTick();
  }

  /**
   * Idempotent. Cancels the next scheduled tick and awaits any in-flight
   * sweep. After resolution, no further `onExpire` callbacks will fire
   * unless `start` is called again.
   */
  async stop(): Promise<void> {
    if (!this.running && !this.inFlight) return;
    this.stopping = true;
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // sweep() never rejects (errors are routed through onExpireError),
        // but be defensive.
      }
    }
  }

  /**
   * Force an immediate sweep. If a sweep is already in flight, waits for
   * it and returns that sweep's result.
   */
  async sweep(): Promise<TTLSweepResult> {
    if (this.inFlight) return this.inFlight;
    const p = this.runSweep();
    this.inFlight = p;
    try {
      return await p;
    } finally {
      if (this.inFlight === p) this.inFlight = null;
    }
  }

  // --- internals -----------------------------------------------------------

  private scheduleNextTick(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // Second tick during in-flight is a no-op (per spec). The caller
      // can still invoke `sweep()` directly, which will piggy-back on
      // the in-flight promise.
      if (this.inFlight) {
        if (this.running && !this.stopping) this.scheduleNextTick();
        return;
      }
      const p = this.runSweep().finally(() => {
        if (this.inFlight === p) this.inFlight = null;
        if (this.running && !this.stopping) this.scheduleNextTick();
      });
      this.inFlight = p;
    }, this.intervalMs);
    // Don't keep the event loop alive solely for TTL polling — matches
    // CompactionScheduler's behaviour.
    if (
      this.timer !== null &&
      typeof (this.timer as { unref?: () => void }).unref === 'function'
    ) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  private async runSweep(): Promise<TTLSweepResult> {
    const start = this.nowFn();
    this.metrics?.counter(METRIC_SWEEP_TOTAL).inc();

    let keysExpired = 0;
    let processed = 0;

    // Materialise the expired prefix up to `batchSize` BEFORE invoking
    // any callbacks. The Expirable's iterator yields against a live
    // index; if `onExpire` (which is async) yields back to the event
    // loop and the consumer mutates the index between yields, the
    // iterator can skip or repeat entries. Materialising first gives
    // us a stable batch to drain.
    const cutoff = this.nowFn();
    const batch: K[] = [];
    for (const key of this.expirable.expiredKeys(cutoff)) {
      batch.push(key);
      if (batch.length >= this.batchSize) break;
    }

    for (const key of batch) {
      // Re-check liveness against the current cutoff in case the key
      // had its TTL cleared or extended between materialisation and
      // now. (The Expirable already filters its index against the map,
      // but `setTTL` may have moved the key further into the future.)
      if (!this.expirable.isExpired(key, cutoff)) continue;
      try {
        await this.onExpire(key);
        this.expirable.clearTTL(key);
        keysExpired += 1;
        this.metrics?.counter(METRIC_KEYS_EXPIRED).inc();
      } catch (err: unknown) {
        if (this.onExpireError) {
          try {
            this.onExpireError(err, key);
          } catch {
            // Error-handler faults must not destabilise the sweeper.
          }
        }
        // Continue to the next key. The TTL is left in place so a
        // future tick retries.
      }
      processed += 1;
    }

    void processed;
    const durationMs = this.nowFn() - start;
    this.metrics?.histogram(METRIC_SWEEP_DURATION).observe(durationMs);
    return { keysExpired, durationMs };
  }
}
