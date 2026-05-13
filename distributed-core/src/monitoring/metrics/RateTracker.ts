/**
 * RateTracker — in-process sliding-window rate primitive.
 *
 * For consumers that need a "current rate per second" number locally
 * (dashboards, throttling decisions, smoke tests) without relying on a
 * Prometheus scrape + `rate(counter[1m])` derivation. Tracks one count
 * per 1-second bucket over a configurable window (default 60s); reads
 * return the average rate across the window.
 *
 * **Tradeoffs:**
 * - O(1) `record()` (single bucket increment), O(N) `rate()` with
 *   N == `windowSeconds` (default 60).
 * - Zero allocation on the hot path; lazy bucket reset (no background
 *   timer or interval — GC-friendly for short-lived processes).
 * - 1-second granularity. Fine for ops/sec; not for sub-second spike
 *   detection.
 * - Single-shot rate over a fixed window. No EWMA / decay weighting,
 *   no variable-window query. Add if a consumer pulls.
 *
 * **Why this shape:** matches the working pattern managed-nosql-store
 * already uses (handoff #376 §2). EWMA / sub-second / variable-window
 * are deferred behind concrete pull signal — see the constitution's
 * "Build on pull signal" rule.
 *
 * @example
 * const reqs = new RateTracker();
 * httpServer.on('request', () => reqs.record());
 * setInterval(() => console.log('req/s:', reqs.rate()), 1000);
 *
 * @public
 */
export class RateTracker {
  private readonly buckets: number[];
  private readonly bucketTs: number[];
  private readonly windowSeconds: number;

  constructor(windowSeconds = 60) {
    if (windowSeconds <= 0 || !Number.isFinite(windowSeconds)) {
      throw new Error(`RateTracker windowSeconds must be a positive finite number; got ${windowSeconds}`);
    }
    this.windowSeconds = Math.floor(windowSeconds);
    this.buckets = new Array(this.windowSeconds).fill(0);
    this.bucketTs = new Array(this.windowSeconds).fill(0);
  }

  /** Record a single event into the current 1-second bucket. */
  record(): void {
    const now = Math.floor(Date.now() / 1000);
    const slot = now % this.windowSeconds;
    if (this.bucketTs[slot] !== now) {
      // Bucket aged out — reset before recording into it.
      this.buckets[slot] = 0;
      this.bucketTs[slot] = now;
    }
    this.buckets[slot]++;
  }

  /**
   * Return the average rate per second over the configured window.
   * Buckets older than `windowSeconds` are excluded (they may still
   * hold stale counts pending a future {@link record} or {@link rate}
   * touching that slot).
   */
  rate(): number {
    const now = Math.floor(Date.now() / 1000);
    let total = 0;
    for (let i = 0; i < this.windowSeconds; i++) {
      if (now - this.bucketTs[i]! < this.windowSeconds) {
        total += this.buckets[i]!;
      }
    }
    return total / this.windowSeconds;
  }

  /** Reset all buckets back to zero. */
  reset(): void {
    this.buckets.fill(0);
    this.bucketTs.fill(0);
  }
}
