/**
 * Retry / backoff layer for `HintedHandoffQueue` (v0.9.0 / U2).
 *
 * Subclass of `HintedHandoffQueue` that adds:
 *   - per-hint `retryCount` counter
 *   - per-hint `nextAttemptAt` gate
 *   - exponential backoff with optional jitter
 *   - DLQ routing once `retryCount` reaches `maxRetries`
 *
 * Purely additive: the parent class's behavior is unchanged when no nack is
 * issued. Existing F4 `HintedHandoffQueue` tests remain green.
 *
 * State for retry bookkeeping lives in a parallel in-memory `Map`. Persisting
 * `retryCount` across process restarts is explicitly out of scope (per brief);
 * a `QueueStore` that durably persists hints will, on restart, re-yield each
 * hint with `retryCount = 0`. That is acceptable — a transient failure that
 * survives a restart is, statistically, a fresh attempt.
 */
import {
  HintedHandoffQueue,
  HintedHandoffOptions,
  Hint,
} from './HintedHandoffQueue';

/**
 * Per-hint retry metadata. Optional on `Hint` itself — pre-existing hints
 * without these fields are treated as `retryCount = 0`, `nextAttemptAt = 0`
 * (immediate eligibility).
 */
export interface RetryHintMeta {
  readonly retryCount: number;
  readonly nextAttemptAt: number;
}

export interface RetryBackoffOptions extends HintedHandoffOptions {
  /** Max retries before routing to DLQ. Default: 5. */
  maxRetries?: number;
  /** Initial backoff in ms. Default: 200. */
  initialBackoffMs?: number;
  /** Multiplier per retry. Default: 2 (exponential). */
  backoffMultiplier?: number;
  /** Cap on backoff. Default: 60_000. */
  maxBackoffMs?: number;
  /**
   * Jitter ratio in [0..1]. Final backoff is uniform-random in
   * `[backoff * (1 - jitter), backoff * (1 + jitter)]`. Default: 0.2.
   */
  jitter?: number;
  /** DLQ destination — async handler called with hint after max retries. */
  dlqHandler?: (hint: Hint, reason: 'max-retries-exceeded') => Promise<void>;
  /** Injectable clock — primarily for tests. Default: `Date.now`. */
  now?: () => number;
  /** Injectable RNG — primarily for tests. Default: `Math.random`. */
  random?: () => number;
}

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_INITIAL_BACKOFF_MS = 200;
const DEFAULT_BACKOFF_MULTIPLIER = 2;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_JITTER = 0.2;

interface MutableRetryMeta {
  retryCount: number;
  nextAttemptAt: number;
}

export class RetryBackoffQueue extends HintedHandoffQueue {
  private readonly retryOpts: {
    maxRetries: number;
    initialBackoffMs: number;
    backoffMultiplier: number;
    maxBackoffMs: number;
    jitter: number;
  };
  private readonly dlqHandler?: (
    hint: Hint,
    reason: 'max-retries-exceeded',
  ) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;

  /** Per-hint retry metadata, keyed by hint id. */
  private readonly meta = new Map<string, MutableRetryMeta>();

  /**
   * Cache of the most recent `Hint` object for each tracked id. Populated
   * when a hint is yielded by drain; consulted by the DLQ path so the
   * handler receives the actual `Hint` (id, payload, timestamps) rather
   * than just the id. Cleared on ack.
   */
  private readonly hintRefs = new Map<string, Hint>();

  constructor(opts: RetryBackoffOptions = {}) {
    super(opts);
    this.retryOpts = {
      maxRetries: opts.maxRetries ?? DEFAULT_MAX_RETRIES,
      initialBackoffMs: opts.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
      backoffMultiplier: opts.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER,
      maxBackoffMs: opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
      jitter: opts.jitter ?? DEFAULT_JITTER,
    };
    if (this.retryOpts.jitter < 0 || this.retryOpts.jitter > 1) {
      throw new Error(
        `RetryBackoffQueue: jitter must be in [0, 1] (got ${this.retryOpts.jitter})`,
      );
    }
    this.dlqHandler = opts.dlqHandler;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
  }

  /**
   * Enqueue a hint and seed its retry metadata at `(retryCount=0,
   * nextAttemptAt=0)` so it is immediately eligible for the next drain.
   */
  override async enqueue(
    targetNodeId: string,
    payload: Buffer | string,
  ): Promise<string> {
    const id = await super.enqueue(targetNodeId, payload);
    this.meta.set(id, { retryCount: 0, nextAttemptAt: 0 });
    return id;
  }

  /**
   * Read-only view of the retry metadata for a hint. Returns null if no
   * metadata is tracked (e.g., the hint was recovered from durable storage
   * post-restart, or has already been ack'd / DLQ'd).
   */
  getRetryMeta(hintId: string): RetryHintMeta | null {
    const m = this.meta.get(hintId);
    if (!m) return null;
    return { retryCount: m.retryCount, nextAttemptAt: m.nextAttemptAt };
  }

  /**
   * Drain hints for a target, skipping any whose `nextAttemptAt > now`.
   *
   * Strategy: the parent iterator walks `tq.hints` from index 0 on every
   * `next()` and returns the first non-in-flight hint. We can't safely
   * release a gated hint mid-pass (the parent would re-yield it on the
   * next call), so instead we KEEP gated hints marked in-flight for the
   * lifetime of the drain pass and release them in `return()` when the
   * caller is done (or on iterator exhaustion).
   *
   * Note: this transiently inflates `inFlightCount` for gated hints during
   * the drain pass, which is fine — `maxInFlightPerTarget` is bounded by
   * `maxQueueDepth`, and gated hints by definition aren't being delivered.
   *
   * The iterator terminates when no more eligible (non-gated, non-in-flight,
   * non-expired) hints remain.
   */
  override drain(targetNodeId: string): AsyncIterable<Hint> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- capture for async iterator closure
    const self = this;
    const inner = super.drain(targetNodeId)[Symbol.asyncIterator]();
    const heldGated: string[] = [];

    const releaseAll = async (): Promise<void> => {
      while (heldGated.length > 0) {
        const id = heldGated.pop()!;
        await self.releaseInFlight(id);
      }
    };

    return {
      [Symbol.asyncIterator](): AsyncIterator<Hint> {
        return {
          async next(): Promise<IteratorResult<Hint>> {

            // eslint-disable-next-line no-constant-condition -- retry loop continues until hint is ready or done
            while (true) {
              const r = await inner.next();
              if (r.done) {
                await releaseAll();
                return { done: true, value: undefined };
              }

              const hint = r.value;
              const m = self.meta.get(hint.id);
              const nextAttemptAt = m?.nextAttemptAt ?? 0;
              if (nextAttemptAt > self.now()) {
                // Keep this hint marked in-flight for the duration of the
                // drain pass so the parent iterator advances past it on the
                // next call. It will be released back to the queue when
                // this iterator finishes (return() or done=true).
                heldGated.push(hint.id);
                continue;
              }

              // Cache the Hint reference so the DLQ path can deliver it.
              self.hintRefs.set(hint.id, hint);
              return { done: false, value: hint };
            }
          },
          async return(): Promise<IteratorResult<Hint>> {
            await releaseAll();
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  /**
   * Mark a previously-drained hint as transiently failed.
   *
   * Increments `retryCount` and computes a fresh `nextAttemptAt`. If the
   * post-increment count meets `maxRetries`, the hint is routed to the DLQ
   * handler (awaited) and then durably removed from the queue.
   *
   * The DLQ handler is awaited before the hint is removed so consumers can
   * persist the dead-lettered hint before it disappears.
   */
  override async nack(hintId: string): Promise<void> {
    const m = this.meta.get(hintId);
    if (!m) {
      // No tracked metadata (e.g., recovered from durable store post-restart
      // or the hint was already removed). Defer to parent's nack semantics.
      await super.nack(hintId);
      return;
    }

    const newCount = m.retryCount + 1;

    if (newCount >= this.retryOpts.maxRetries) {
      m.retryCount = newCount;
      await this.routeToDLQ(hintId, 'max-retries-exceeded');
      return;
    }

    const backoff = this.computeBackoff(newCount);
    m.retryCount = newCount;
    m.nextAttemptAt = this.now() + backoff;

    // Release the in-flight flag so the next drain (after backoff) can
    // re-yield this hint. Parent's nack does exactly this.
    await super.nack(hintId);
  }

  /**
   * Mark a hint as successfully delivered. Cleans up retry metadata and
   * defers to the parent's ack for durable removal.
   */
  override async ack(hintId: string): Promise<void> {
    this.meta.delete(hintId);
    this.hintRefs.delete(hintId);
    await super.ack(hintId);
  }

  /**
   * Compute the backoff for a given retry count.
   *
   * `retryCount` here is 1-based — i.e., after the first failed attempt,
   * `computeBackoff(1)` returns the FIRST backoff = `initialBackoffMs`
   * (modulo jitter and the max cap).
   */
  private computeBackoff(retryCount: number): number {
    const base = Math.min(
      this.retryOpts.initialBackoffMs *
        Math.pow(this.retryOpts.backoffMultiplier, retryCount - 1),
      this.retryOpts.maxBackoffMs,
    );
    if (this.retryOpts.jitter === 0) return Math.max(0, Math.floor(base));
    // Uniform random in [base * (1 - jitter), base * (1 + jitter)].
    const span = 2 * this.retryOpts.jitter;
    const factor = 1 - this.retryOpts.jitter + this.random() * span;
    return Math.max(0, Math.floor(base * factor));
  }

  /**
   * Route a hint to the DLQ handler (if any), then durably remove it. If
   * the DLQ handler throws, the error propagates and the hint is NOT
   * removed — the in-flight flag is released back so the next drain
   * re-yields the hint (with retryCount already at the cap). Callers can
   * decide whether to retry the DLQ handler.
   */
  private async routeToDLQ(
    hintId: string,
    reason: 'max-retries-exceeded',
  ): Promise<void> {
    const cached = this.hintRefs.get(hintId);

    if (this.dlqHandler && cached) {
      try {
        await this.dlqHandler(cached, reason);
      } catch (err: unknown) {
        // Release the in-flight flag so the next drain re-yields the hint.
        // We do NOT decrement retryCount — the hint stays at the cap; the
        // very next nack will route to DLQ again.
        await this.releaseInFlight(hintId);
        throw err;
      }
    }

    // Durably remove; clears meta + hintRefs.
    await this.ack(hintId);
  }

  /**
   * Release a hint's in-flight flag without incrementing retryCount.
   *
   * Used by the gated-drain path (a hint whose `nextAttemptAt` is still in
   * the future is released back to the queue without bumping its retry
   * counter). Bypasses our own `nack` override by invoking the parent's
   * implementation directly.
   */
  private async releaseInFlight(hintId: string): Promise<void> {
    await HintedHandoffQueue.prototype.nack.call(this, hintId);
  }
}
