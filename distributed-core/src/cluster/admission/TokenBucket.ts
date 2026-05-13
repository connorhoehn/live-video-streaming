/**
 * TokenBucket — a generic token bucket rate limiter for admission control.
 *
 * Supports:
 * - Configurable refill rate (tokens per second)
 * - Burst capacity: unused tokens accumulate up to maxBurstSeconds
 * - Thread-safe consume semantics (try or unconditional)
 */

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface TokenBucketConfig {
  /** Maximum number of tokens the bucket can hold. */
  capacity: number;
  /** Tokens added per second. */
  refillRate: number;
  /** Maximum seconds of burst capacity that can accumulate. Default 300. */
  maxBurstSeconds?: number;
}

// ─── TokenBucket ───────────────────────────────────────────────────────────────

/**
 * Token bucket that refills at a constant rate per second.
 * Supports burst capacity: up to `maxBurstSeconds` of unused capacity can accumulate.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefillTime: number;
  private refillRate: number;
  private readonly maxBurstSeconds: number;
  private readonly capacity: number;

  constructor(config: TokenBucketConfig, now?: number) {
    this.capacity = config.capacity;
    this.refillRate = config.refillRate;
    this.maxBurstSeconds = config.maxBurstSeconds ?? 300;
    // Start with burst capacity (maxBurstSeconds worth), capped at capacity
    this.tokens = Math.min(config.capacity, this.refillRate * this.maxBurstSeconds);
    this.lastRefillTime = now ?? Date.now();
  }

  /**
   * Refill tokens based on elapsed time since last refill.
   * Caps at the lesser of `capacity` and `maxBurstSeconds * refillRate`.
   */
  refill(now?: number): void {
    const t = now ?? Date.now();
    const elapsedMs = t - this.lastRefillTime;
    if (elapsedMs <= 0) return;

    const elapsedSeconds = elapsedMs / 1000;
    const newTokens = elapsedSeconds * this.refillRate;
    const maxTokens = Math.min(this.capacity, this.refillRate * this.maxBurstSeconds);
    this.tokens = Math.min(this.tokens + newTokens, maxTokens);
    this.lastRefillTime = t;
  }

  /**
   * Try to consume `tokens` from the bucket. Returns true if successful
   * (tokens were available), false if insufficient tokens.
   */
  tryConsume(tokens: number, now?: number): boolean {
    const t = now ?? Date.now();
    this.refill(t);
    if (this.tokens >= tokens) {
      this.tokens -= tokens;
      return true;
    }
    return false;
  }

  /** Current available token count. */
  available(now?: number): number {
    const t = now ?? Date.now();
    this.refill(t);
    return this.tokens;
  }

  /** Reset the bucket to full capacity. */
  reset(now?: number): void {
    const t = now ?? Date.now();
    this.tokens = Math.min(this.capacity, this.refillRate * this.maxBurstSeconds);
    this.lastRefillTime = t;
  }

  /** Get the current refill rate (tokens/sec). */
  getRefillRate(): number {
    return this.refillRate;
  }

  /** Update the refill rate dynamically (used by adaptive capacity). */
  setRefillRate(rate: number): void {
    this.refillRate = rate;
  }
}
