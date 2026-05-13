/**
 * Per-identity quotas / throttling (T14 / library-expansion-3).
 *
 * Mirrors Kafka client quotas (produce/fetch caps per user/clientId/topic)
 * with an SQS-account-rate-limit shape. The library's existing
 * `RateLimiter` (src/common/RateLimiter.ts) is per-key token-bucket but
 * constructed with a single rate; T14 ships a higher-level
 * `QuotaManager` that holds *per-identity* limits and exposes
 * checkProduce / checkConsume / storage-tracking primitives.
 *
 * Design choices:
 *   - Token bucket (not sliding window). Matches the existing
 *     RateLimiter and is the simpler primitive. Sliding-window can be
 *     added as an alternative impl when a consumer asks for it.
 *   - Multi-tenancy fairness: quotas are per-identity buckets — an
 *     over-quota tenant does NOT block other tenants. There is no
 *     shared-pool semantics in this primitive.
 *   - Persistence: not the library's concern. The reference impl is
 *     in-memory; consumers wanting cluster-wide consensus on limits
 *     swap in a Raft-backed `QuotaManager`.
 *   - Scope: produce-msg-rate, consume-msg-rate, and storage-bytes
 *     limits per identity. All optional — set only what matters.
 *
 * No active consumer pull signal at the time of writing — this primitive
 * exists so a future multi-tenant consumer doesn't have to invent it.
 *
 * Composes with: future T6 ConsumerGroup (rate-limit per groupId),
 * existing MetricsRegistry (consumer wires `dc_quota_*` counters off
 * check results — library does NOT auto-emit metrics here).
 */

// =============================================================================
// Types
// =============================================================================

/** Per-identity limits. All optional — undefined means "no cap on this dimension." */
export interface QuotaLimits {
  /** Cap on produce-side msg rate (msgs per second). */
  produceMsgsPerSec?: number;
  /** Cap on consume-side msg rate (msgs per second). */
  consumeMsgsPerSec?: number;
  /** Hard cap on per-identity storage (bytes). */
  storageBytes?: number;
  /**
   * Burst capacity in messages. Defaults to `produceMsgsPerSec` /
   * `consumeMsgsPerSec` (1-second burst). Caller can override for
   * heavier bursts.
   */
  produceBurst?: number;
  consumeBurst?: number;
}

/** Per-identity usage snapshot. */
export interface QuotaUsage {
  /** Tokens currently available in the produce bucket. Null when no produce limit. */
  produceTokensAvailable: number | null;
  /** Tokens currently available in the consume bucket. Null when no consume limit. */
  consumeTokensAvailable: number | null;
  /** Current tracked storage bytes. 0 when never recorded. */
  storageBytes: number;
}

/** Per-identity full row (limits + usage) for `listQuotas`. */
export interface QuotaRow {
  readonly identity: string;
  readonly limits: QuotaLimits;
  readonly usage: QuotaUsage;
}

/** Result of `checkProduce` / `checkConsume`. */
export interface QuotaCheckResult {
  allowed: boolean;
  /** ms until enough tokens are available. Set only when `allowed=false`. */
  retryAfterMs?: number;
}

/** Result of `recordStorage` / storage-related checks. */
export interface StorageCheckResult {
  allowed: boolean;
  /** Bytes currently used (post-record on success; pre-record on denial). */
  bytesAfter: number;
}

/** Quota-manager contract. */
export interface QuotaManager {
  /**
   * Set or replace the limits for `identity`. Tokens and storage usage
   * for that identity are reset (the prior bucket is dropped). Use
   * `clearQuota` to remove tracking entirely.
   */
  setQuota(identity: string, limits: QuotaLimits): Promise<void>;

  /** Remove the quota config + usage tracking for an identity. */
  clearQuota(identity: string): Promise<void>;

  /** Return current limits or null when the identity has no quota set. */
  getQuota(identity: string): Promise<QuotaLimits | null>;

  /** All known identities with their limits + usage. */
  listQuotas(): Promise<ReadonlyArray<QuotaRow>>;

  /**
   * Attempt to consume `count` produce tokens. When the identity has no
   * produce limit, always succeeds. With a limit, returns `allowed=false`
   * and a retry hint when the bucket is empty.
   */
  checkProduce(identity: string, count: number): Promise<QuotaCheckResult>;

  /** Symmetrical to `checkProduce`. */
  checkConsume(identity: string, count: number): Promise<QuotaCheckResult>;

  /**
   * Atomic check-and-add for storage. When `identity` has no
   * storageBytes cap, always succeeds. Otherwise, succeeds iff
   * `currentBytes + delta <= storageBytes`. On success, the counter
   * advances by `delta`; on failure the counter is unchanged.
   */
  recordStorage(identity: string, delta: number): Promise<StorageCheckResult>;

  /** Adjust the storage counter without enforcing the limit (e.g. on delete). Negative values allowed. */
  releaseStorage(identity: string, delta: number): Promise<void>;

  /** Snapshot current usage. */
  getUsage(identity: string): Promise<QuotaUsage | null>;
}

// =============================================================================
// Reference impl
// =============================================================================

interface Bucket {
  /** Tokens currently available. */
  tokens: number;
  /** Bucket capacity. */
  burst: number;
  /** Refill rate (tokens / ms). */
  refillRate: number;
  lastRefillAtMs: number;
}

interface IdentityState {
  limits: QuotaLimits;
  produceBucket: Bucket | null;
  consumeBucket: Bucket | null;
  storageBytes: number;
}

/** Options for `InMemoryQuotaManager`. */
export interface InMemoryQuotaManagerOptions {
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** In-memory quota manager. */
export class InMemoryQuotaManager implements QuotaManager {
  private readonly identities = new Map<string, IdentityState>();
  private readonly nowFn: () => number;

  constructor(opts: InMemoryQuotaManagerOptions = {}) {
    this.nowFn = opts.now ?? Date.now;
  }

  async setQuota(identity: string, limits: QuotaLimits): Promise<void> {
    const now = this.nowFn();
    const produceBucket = this.makeBucket(limits.produceMsgsPerSec, limits.produceBurst, now);
    const consumeBucket = this.makeBucket(limits.consumeMsgsPerSec, limits.consumeBurst, now);
    this.identities.set(identity, {
      limits: { ...limits },
      produceBucket,
      consumeBucket,
      storageBytes: 0,
    });
  }

  async clearQuota(identity: string): Promise<void> {
    this.identities.delete(identity);
  }

  async getQuota(identity: string): Promise<QuotaLimits | null> {
    const state = this.identities.get(identity);
    return state ? { ...state.limits } : null;
  }

  async listQuotas(): Promise<ReadonlyArray<QuotaRow>> {
    const now = this.nowFn();
    const out: QuotaRow[] = [];
    for (const [identity, state] of this.identities) {
      out.push({
        identity,
        limits: { ...state.limits },
        usage: this.usageSnapshot(state, now),
      });
    }
    return out;
  }

  async checkProduce(identity: string, count: number): Promise<QuotaCheckResult> {
    return this.consumeFromBucket(identity, count, 'produce');
  }

  async checkConsume(identity: string, count: number): Promise<QuotaCheckResult> {
    return this.consumeFromBucket(identity, count, 'consume');
  }

  async recordStorage(identity: string, delta: number): Promise<StorageCheckResult> {
    if (delta < 0) {
      throw new Error('recordStorage delta must be >= 0; use releaseStorage for decreases');
    }
    const state = this.identities.get(identity);
    if (!state || state.limits.storageBytes === undefined) {
      // No limit configured → always allow; track usage if state exists.
      if (state) state.storageBytes += delta;
      return { allowed: true, bytesAfter: state?.storageBytes ?? 0 };
    }
    const proposed = state.storageBytes + delta;
    if (proposed > state.limits.storageBytes) {
      return { allowed: false, bytesAfter: state.storageBytes };
    }
    state.storageBytes = proposed;
    return { allowed: true, bytesAfter: proposed };
  }

  async releaseStorage(identity: string, delta: number): Promise<void> {
    const state = this.identities.get(identity);
    if (!state) return;
    state.storageBytes = Math.max(0, state.storageBytes - delta);
  }

  async getUsage(identity: string): Promise<QuotaUsage | null> {
    const state = this.identities.get(identity);
    if (!state) return null;
    return this.usageSnapshot(state, this.nowFn());
  }

  // ---- internals ----------------------------------------------------------

  private makeBucket(
    msgsPerSec: number | undefined,
    burst: number | undefined,
    now: number,
  ): Bucket | null {
    if (msgsPerSec === undefined) return null;
    if (msgsPerSec <= 0) {
      throw new Error('msgsPerSec must be > 0');
    }
    const cap = burst ?? msgsPerSec;
    if (cap <= 0) {
      throw new Error('burst must be > 0');
    }
    return {
      tokens: cap,
      burst: cap,
      refillRate: msgsPerSec / 1_000,
      lastRefillAtMs: now,
    };
  }

  private refill(bucket: Bucket, now: number): void {
    const elapsedMs = now - bucket.lastRefillAtMs;
    if (elapsedMs <= 0) return;
    bucket.tokens = Math.min(bucket.burst, bucket.tokens + elapsedMs * bucket.refillRate);
    bucket.lastRefillAtMs = now;
  }

  private consumeFromBucket(
    identity: string,
    count: number,
    side: 'produce' | 'consume',
  ): QuotaCheckResult {
    if (count <= 0) {
      throw new Error('count must be > 0');
    }
    const state = this.identities.get(identity);
    if (!state) {
      // Unknown identity → no quota → allow.
      return { allowed: true };
    }
    const bucket = side === 'produce' ? state.produceBucket : state.consumeBucket;
    if (bucket === null) {
      // No limit on this side.
      return { allowed: true };
    }
    const now = this.nowFn();
    this.refill(bucket, now);
    if (count > bucket.burst) {
      // Request exceeds the bucket's max capacity — even an empty bucket
      // refilling at full speed can never satisfy this. Surface the
      // theoretical wait but flag denial.
      const retryAfterMs = Math.ceil((count - bucket.tokens) / bucket.refillRate);
      return { allowed: false, retryAfterMs };
    }
    if (bucket.tokens >= count) {
      bucket.tokens -= count;
      return { allowed: true };
    }
    const deficit = count - bucket.tokens;
    const retryAfterMs = Math.ceil(deficit / bucket.refillRate);
    return { allowed: false, retryAfterMs };
  }

  private usageSnapshot(state: IdentityState, now: number): QuotaUsage {
    if (state.produceBucket) this.refill(state.produceBucket, now);
    if (state.consumeBucket) this.refill(state.consumeBucket, now);
    return {
      produceTokensAvailable: state.produceBucket
        ? Math.floor(state.produceBucket.tokens)
        : null,
      consumeTokensAvailable: state.consumeBucket
        ? Math.floor(state.consumeBucket.tokens)
        : null,
      storageBytes: state.storageBytes,
    };
  }
}
