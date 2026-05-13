/**
 * Replay-from-offset / time-travel reads (T17 / library-expansion-3).
 *
 * Read primitive over an append-only envelope log: walk a bounded slice
 * (by offset or wall-clock time) and invoke a handler per envelope.
 * Mirrors Kafka's `consumer.seek(partition, offset)` + retention-window
 * read semantics, shaped for envelope streams.
 *
 * Use cases (per task description):
 *   - Reprocess events from N hours ago after fixing a downstream bug.
 *   - Bootstrap a new consumer with full history.
 *   - Build CQRS-style read models from event log.
 *
 * Library does NOT ship a durable WAL / time-index — those are
 * consumer concerns. The reference `InMemoryReplayLog<T>` keeps an
 * in-memory ordered array (offset = array index), supports time-based
 * seek via linear scan, and serves as a template for durable impls
 * backed by WAL + secondary timestamp index.
 *
 * Documented contracts:
 *
 *   - **Idempotency**: the handler MUST be idempotent. Replay produces
 *     duplicates if the handler has already processed the offset on a
 *     prior run. The library does not track replay completion — that's
 *     the caller's concern (commit offsets to T7 OffsetStore when it
 *     ships, or maintain their own bookmark).
 *
 *   - **Retention/compaction**: replay-from-earliest after compaction
 *     yields only post-compaction entries — the library cannot
 *     reconstitute evicted history. Reference impl never compacts;
 *     durable impls document their retention policy.
 *
 *   - **Time-based seek**: `from: { atMs }` resolves to the first
 *     entry whose `enqueuedAtMs >= atMs` (inclusive). `to: { atMs }`
 *     resolves to the first entry whose `enqueuedAtMs > atMs`
 *     (exclusive — the slice is half-open `[from, to)`).
 *
 *   - **Concurrency**: with `concurrency=1` (default) handlers execute
 *     in strict offset order. With `concurrency>1` invocation starts
 *     in offset order (chunked dispatch) but completion may interleave;
 *     handler MUST tolerate this.
 *
 *   - **Error semantics**: if the handler throws, replay aborts
 *     immediately and re-throws. `lastOffset` reflects the last
 *     successfully-handled offset before the throw. Caller decides
 *     whether to retry from `lastOffset + 1`.
 *
 *   - **Abort**: caller can pass an `AbortSignal`; replay returns
 *     early with `aborted: true` and the partial result. The signal
 *     is also exposed to the handler via `ctx.signal`.
 */

import type { Envelope } from '../envelope/Envelope';

// =============================================================================
// Types
// =============================================================================

/**
 * Replay range endpoint.
 *
 *   - `number` — explicit offset (0-indexed).
 *   - `{ atMs }` — wall-clock seek; resolves via timestamp index.
 *   - `'earliest'` — synonym for offset 0.
 *   - `'latest'` — synonym for current end-of-log.
 */
export type OffsetSpec = number | { atMs: number } | 'earliest' | 'latest';

/** Per-handler-invocation context. */
export interface ReplayContext {
  /** The offset of the envelope being handled. */
  readonly offset: number;
  /** The envelope's enqueuedAtMs (cached for handler convenience). */
  readonly enqueuedAtMs: number;
  /** Aborts when the caller's external signal aborts. */
  readonly signal: AbortSignal;
}

/** Options for `Replayer.replay`. */
export interface ReplayOptions<T> {
  /** Lower bound (inclusive). */
  from: OffsetSpec;
  /**
   * Upper bound (exclusive). Defaults to `'latest'` (replay through
   * end-of-log).
   */
  to?: OffsetSpec;
  /** Per-envelope handler. Library re-throws on first rejection. */
  handler: (env: Envelope<T>, ctx: ReplayContext) => Promise<void>;
  /** Worker concurrency. Default 1 (strict offset order). */
  concurrency?: number;
  /** Optional caller-supplied abort signal. */
  signal?: AbortSignal;
}

/** Result of `Replayer.replay`. */
export interface ReplayResult {
  /** Number of handler invocations that resolved successfully. */
  replayed: number;
  /** Last successfully-handled offset, or -1 if none. */
  lastOffset: number;
  /** True iff the run terminated early due to the abort signal. */
  aborted: boolean;
}

/** Replayer contract. */
export interface Replayer<T> {
  replay(opts: ReplayOptions<T>): Promise<ReplayResult>;
}

/** Append-only log + Replayer. The reference impl exposes both. */
export interface ReplayLog<T> extends Replayer<T> {
  /** Append an envelope to the log. Returns the assigned offset. */
  append(env: Envelope<T>): number;
  /** Total entries (= one past the last assigned offset). */
  size(): number;
  /** Pluck a single offset — null on out-of-bounds. */
  at(offset: number): Envelope<T> | null;
  /** Drop everything. */
  clear(): void;
}

// =============================================================================
// Reference impl
// =============================================================================

/** Options for `InMemoryReplayLog`. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- reserved for future expansion
export interface InMemoryReplayLogOptions {
  /** Reserved for future use (no current options). */
}

/**
 * In-memory append-only log + Replayer. Offset is the array index.
 * Time-based seek does a linear scan; durable impls should layer a
 * timestamp-secondary-index on top of WAL for O(log n) seek.
 */
export class InMemoryReplayLog<T> implements ReplayLog<T> {
  private readonly entries: Envelope<T>[] = [];

  constructor(_opts: InMemoryReplayLogOptions = {}) { /* noop */ }

  append(env: Envelope<T>): number {
    const offset = this.entries.length;
    this.entries.push(env);
    return offset;
  }

  size(): number {
    return this.entries.length;
  }

  at(offset: number): Envelope<T> | null {
    if (offset < 0 || offset >= this.entries.length) return null;
    return this.entries[offset];
  }

  clear(): void {
    this.entries.length = 0;
  }

  async replay(opts: ReplayOptions<T>): Promise<ReplayResult> {
    const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1));
    const fromOffset = this.resolveFrom(opts.from);
    const toOffset = this.resolveTo(opts.to ?? 'latest');
    const externalSignal = opts.signal ?? makeNeverAbortingSignal();

    if (toOffset <= fromOffset) {
      return {
        replayed: 0,
        lastOffset: -1,
        aborted: externalSignal.aborted,
      };
    }

    let replayed = 0;
    let lastOffset = -1;

    if (concurrency === 1) {
      for (let off = fromOffset; off < toOffset; off++) {
        if (externalSignal.aborted) {
          return { replayed, lastOffset, aborted: true };
        }
        const env = this.entries[off];
        const ctx: ReplayContext = {
          offset: off,
          enqueuedAtMs: env.enqueuedAtMs,
          signal: externalSignal,
        };
        await opts.handler(env, ctx);
        replayed += 1;
        lastOffset = off;
      }
      return { replayed, lastOffset, aborted: false };
    }

    // Concurrent path: chunked dispatch. Each chunk runs in parallel;
    // chunks are sequential so we don't unbounded-race the whole range.
    for (let chunkStart = fromOffset; chunkStart < toOffset; chunkStart += concurrency) {
      if (externalSignal.aborted) {
        return { replayed, lastOffset, aborted: true };
      }
      const chunkEnd = Math.min(chunkStart + concurrency, toOffset);
      const promises: Array<Promise<{ offset: number }>> = [];
      for (let off = chunkStart; off < chunkEnd; off++) {
        const env = this.entries[off];
        const ctx: ReplayContext = {
          offset: off,
          enqueuedAtMs: env.enqueuedAtMs,
          signal: externalSignal,
        };
        promises.push(opts.handler(env, ctx).then(() => ({ offset: off })));
      }
      // If any rejects, Promise.all rejects synchronously with the first error.
      const settled = await Promise.all(promises);
      replayed += settled.length;
      // lastOffset = last in chunk (highest offset in this batch).
      lastOffset = chunkEnd - 1;
    }

    return { replayed, lastOffset, aborted: false };
  }

  // ---- internals ----------------------------------------------------------

  private resolveFrom(spec: OffsetSpec): number {
    if (spec === 'earliest') return 0;
    if (spec === 'latest') return this.entries.length;
    if (typeof spec === 'number') return Math.max(0, Math.floor(spec));
    return this.firstAtOrAfter(spec.atMs);
  }

  private resolveTo(spec: OffsetSpec): number {
    if (spec === 'earliest') return 0;
    if (spec === 'latest') return this.entries.length;
    if (typeof spec === 'number') {
      return Math.min(this.entries.length, Math.max(0, Math.floor(spec)));
    }
    return this.firstAfter(spec.atMs);
  }

  /** First offset whose enqueuedAtMs >= target. */
  private firstAtOrAfter(targetMs: number): number {
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].enqueuedAtMs >= targetMs) return i;
    }
    return this.entries.length;
  }

  /** First offset whose enqueuedAtMs > target. */
  private firstAfter(targetMs: number): number {
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].enqueuedAtMs > targetMs) return i;
    }
    return this.entries.length;
  }
}

function makeNeverAbortingSignal(): AbortSignal {
  return new AbortController().signal;
}
