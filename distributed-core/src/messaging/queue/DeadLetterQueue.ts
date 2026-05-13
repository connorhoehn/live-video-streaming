/**
 * Dead-letter queue inspection + redrive primitives (T9 / library-expansion-3).
 *
 * Operator-grade DLQ surface for ops who need to (a) see what's stuck and
 * why, (b) selectively redrive after a downstream bug is fixed, (c) purge
 * entries that should never be retried.
 *
 * Library context: v0.9 U2 `RetryBackoffQueue` routes max-retries-exceeded
 * hints via a fire-and-forget `dlqHandler` callback. It does NOT store the
 * failed messages itself. T9 ships the storage + admin surface as a
 * standalone primitive that consumers wire into their `dlqHandler`
 * callback (or any other failure-routing path):
 *
 *   const dlq = new InMemoryDeadLetterQueue<JobBody>({
 *     redriveSink: { enqueue: (env) => sourceQueue.enqueue(env) },
 *   });
 *
 *   const retryQueue = new RetryBackoffQueue({
 *     ...
 *     dlqHandler: async (hint, reason) => {
 *       await dlq.put(hint.envelope, {
 *         lastError: hint.lastError,
 *         failedAtMs: Date.now(),
 *         totalAttempts: hint.attempts,
 *       });
 *     },
 *   });
 *
 * Deliberate non-decisions (consumer's call):
 *  - **Authz**: redrive and purge are destructive-shaped. Library exposes
 *    them; consumers wrap behind their own role / audit layer.
 *  - **Persistence**: in-memory reference impl. Consumers wanting
 *    durability swap in their own `DeadLetterQueue<T>` implementation
 *    backed by KVStore (v0.8) or any other store.
 *  - **Retention**: no automatic TTL on DLQ entries. Consumers run their
 *    own retention sweeper using `purgeAll({ filter: { sinceMs: ... } })`.
 *
 * Composes with T13's structural `DLQEntryLike<T>` — `DLQEntry<T>` here
 * extends that shape with `attemptHistory`, so a `DeadLetterQueue<T>`'s
 * `list()` output is consumable by T13's `aggregateFailures` /
 * `summarizeQueue` helpers.
 */

import type { Envelope, EnvelopeId } from '../envelope/Envelope';
import { paginatePending, type Page, type DLQEntryLike } from './Inspector';

// =============================================================================
// Types
// =============================================================================

/** One entry in a DLQEntry's bounded attempt history. */
export interface AttemptRecord {
  readonly atMs: number;
  readonly error: string;
}

/**
 * DLQ entry shape. Extends T13's structural `DLQEntryLike<T>` with a
 * bounded `attemptHistory`. Consumer code that operates on
 * `DLQEntryLike<T>` (the structural minimum) accepts this richer type
 * by structural conformance.
 */
export interface DLQEntry<T> extends DLQEntryLike<T> {
  readonly envelope: Envelope<T>;
  readonly lastError: string;
  readonly failedAtMs: number;
  readonly totalAttempts: number;
  /**
   * Attempt history, oldest first, capped at the configured
   * `attemptHistoryCap`. Most-recent failure is `attemptHistory[length - 1]`.
   */
  readonly attemptHistory: ReadonlyArray<AttemptRecord>;
}

/** Inputs for `DeadLetterQueue.put`. */
export interface PutOptions {
  /** Error message describing the most-recent failure. */
  lastError: string;
  /** ms epoch of the most-recent failure. */
  failedAtMs: number;
  /** Total attempts (including the one that just failed). */
  totalAttempts: number;
}

/** Filter shape used by list / redriveAll / purgeAll. */
export interface DLQFilter {
  /** Inclusive lower-bound on `failedAtMs`. */
  sinceMs?: number;
  /**
   * Regex tested against `lastError`. Only entries matching pass through.
   * Library applies the regex via `RegExp.prototype.test`, no flag
   * normalization — caller controls case-sensitivity.
   */
  failureKindMatches?: RegExp;
}

/** Options for `DeadLetterQueue.list`. */
export interface DLQListOptions extends DLQFilter {
  /** Page size. Defaults to 50. */
  limit?: number;
  /** Opaque cursor (envelope id) from prior page's `nextCursor`. */
  cursor?: string;
}

/** Options for `DeadLetterQueue.redrive`. */
export interface RedriveOptions {
  /**
   * When true, the redriven envelope's `attemptCount` is reset to 0 and
   * `lastAttemptAtMs` is dropped. Useful when ops has fixed the
   * downstream bug and wants a clean retry budget. Default: false.
   */
  resetAttempts?: boolean;
}

/** Result of `DeadLetterQueue.redrive`. */
export interface RedriveResult {
  /** Count of entries successfully re-enqueued and removed from the DLQ. */
  redriven: number;
  /** Per-id reasons for any entries that could NOT be redriven. */
  failed: ReadonlyArray<{ id: EnvelopeId; reason: string }>;
}

/** Options for `DeadLetterQueue.redriveAll`. */
export interface RedriveAllOptions {
  filter?: DLQFilter;
  resetAttempts?: boolean;
  /**
   * Safety cap — at most this many entries will be redriven in a single
   * call. Defaults to 100 to limit blast radius. Use multiple calls for
   * larger sets.
   */
  limit?: number;
}

/** Options for `DeadLetterQueue.purgeAll`. */
export interface PurgeAllOptions {
  filter?: DLQFilter;
  /** Safety cap; defaults to unlimited (entire matched set). */
  limit?: number;
}

/** Result of `DeadLetterQueue.purge` / `purgeAll`. */
export interface PurgeResult {
  purged: number;
}

/**
 * Sink the DLQ uses on redrive. Typically wraps the consumer's source
 * queue. Throw / reject to signal a redrive failure for that id.
 */
export interface RedriveSink<T> {
  enqueue(env: Envelope<T>): Promise<void>;
}

/**
 * Operator-facing DLQ contract. Implementations decide storage policy
 * (memory vs durable) and read consistency.
 */
export interface DeadLetterQueue<T> {
  /**
   * Insert (or upsert) a failure record. Idempotent on `envelope.id` —
   * a repeat `put` for an existing id appends to `attemptHistory`,
   * updates `lastError`/`failedAtMs`/`totalAttempts`.
   */
  put(env: Envelope<T>, opts: PutOptions): Promise<void>;

  /** Page-shaped list with optional filters. */
  list(opts?: DLQListOptions): Promise<Page<DLQEntry<T>>>;

  /** Single-entry lookup by envelope id. */
  peek(id: EnvelopeId): Promise<DLQEntry<T> | null>;

  /** Total entry count (post-filter when `opts.filter` is supplied). */
  size(opts?: { filter?: DLQFilter }): Promise<number>;

  /**
   * Redrive selected entries: re-enqueue via `redriveSink` and remove
   * from the DLQ on success. Per-id failures are returned in `failed`.
   */
  redrive(ids: ReadonlyArray<EnvelopeId>, opts?: RedriveOptions): Promise<RedriveResult>;

  /**
   * Redrive entries matching an optional filter. Bounded by `limit` to
   * cap blast radius (default 100).
   */
  redriveAll(opts?: RedriveAllOptions): Promise<RedriveResult>;

  /** Remove the supplied ids. Missing ids are counted as no-op (not failures). */
  purge(ids: ReadonlyArray<EnvelopeId>): Promise<PurgeResult>;

  /** Remove entries matching an optional filter. */
  purgeAll(opts?: PurgeAllOptions): Promise<PurgeResult>;
}

// =============================================================================
// Reference impl
// =============================================================================

/** Options for `InMemoryDeadLetterQueue`. */
export interface InMemoryDeadLetterQueueOptions<T> {
  /**
   * Sink for redrive. Typically `{ enqueue: (env) => sourceQueue.enqueue(env) }`.
   */
  redriveSink: RedriveSink<T>;
  /**
   * Bound on `attemptHistory` length. Older records are dropped first.
   * Defaults to 10.
   */
  attemptHistoryCap?: number;
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_ATTEMPT_HISTORY_CAP = 10;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_REDRIVE_ALL_LIMIT = 100;

/**
 * In-memory DLQ. Storage: `Map<EnvelopeId, DLQEntry<T>>` preserving
 * insertion order. Suitable for in-process consumers, tests, and as a
 * template for distributed implementations.
 */
export class InMemoryDeadLetterQueue<T> implements DeadLetterQueue<T> {
  private readonly entries = new Map<EnvelopeId, DLQEntry<T>>();
  private readonly redriveSink: RedriveSink<T>;
  private readonly attemptHistoryCap: number;

  constructor(opts: InMemoryDeadLetterQueueOptions<T>) {
    this.redriveSink = opts.redriveSink;
    this.attemptHistoryCap = opts.attemptHistoryCap ?? DEFAULT_ATTEMPT_HISTORY_CAP;
    if (this.attemptHistoryCap < 1) {
      throw new Error('attemptHistoryCap must be >= 1');
    }
  }

  async put(env: Envelope<T>, opts: PutOptions): Promise<void> {
    const existing = this.entries.get(env.id);
    const newRecord: AttemptRecord = { atMs: opts.failedAtMs, error: opts.lastError };

    if (existing === undefined) {
      this.entries.set(env.id, {
        envelope: env,
        lastError: opts.lastError,
        failedAtMs: opts.failedAtMs,
        totalAttempts: opts.totalAttempts,
        attemptHistory: [newRecord],
      });
      return;
    }

    const history = existing.attemptHistory.length >= this.attemptHistoryCap
      ? existing.attemptHistory.slice(existing.attemptHistory.length - this.attemptHistoryCap + 1)
      : existing.attemptHistory.slice();
    history.push(newRecord);

    this.entries.set(env.id, {
      envelope: env,
      lastError: opts.lastError,
      failedAtMs: opts.failedAtMs,
      totalAttempts: opts.totalAttempts,
      attemptHistory: history,
    });
  }

  async list(opts: DLQListOptions = {}): Promise<Page<DLQEntry<T>>> {
    const all = this.matching(opts);
    // Reuse paginatePending's slice-by-id-cursor semantics. Adapt by
    // mapping to a parallel envelope-shaped array, paginating, then
    // mapping back. paginatePending only inspects `id` so this is safe.
    const pseudoPending = all.map((e) => e.envelope);
    const page = paginatePending(pseudoPending, {
      limit: opts.limit ?? DEFAULT_LIST_LIMIT,
      cursor: opts.cursor,
    });
    const itemsById = new Map(all.map((e) => [e.envelope.id, e]));
    const items = page.items
      .map((env) => itemsById.get(env.id))
      .filter((e): e is DLQEntry<T> => e !== undefined);
    return { items, nextCursor: page.nextCursor };
  }

  async peek(id: EnvelopeId): Promise<DLQEntry<T> | null> {
    return this.entries.get(id) ?? null;
  }

  async size(opts: { filter?: DLQFilter } = {}): Promise<number> {
    if (!opts.filter) return this.entries.size;
    return this.matching(opts.filter).length;
  }

  async redrive(
    ids: ReadonlyArray<EnvelopeId>,
    opts: RedriveOptions = {},
  ): Promise<RedriveResult> {
    let redriven = 0;
    const failed: { id: EnvelopeId; reason: string }[] = [];

    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry === undefined) {
        failed.push({ id, reason: 'not-found' });
        continue;
      }
      const env = opts.resetAttempts ? this.resetAttempts(entry.envelope) : entry.envelope;
      try {
        await this.redriveSink.enqueue(env);
        this.entries.delete(id);
        redriven += 1;
      } catch (err: unknown) {
        failed.push({ id, reason: errorMessage(err) });
      }
    }

    return { redriven, failed };
  }

  async redriveAll(opts: RedriveAllOptions = {}): Promise<RedriveResult> {
    const limit = opts.limit ?? DEFAULT_REDRIVE_ALL_LIMIT;
    const matched = this.matching(opts.filter ?? {}).slice(0, Math.max(0, limit));
    const ids = matched.map((e) => e.envelope.id);
    return this.redrive(ids, { resetAttempts: opts.resetAttempts });
  }

  async purge(ids: ReadonlyArray<EnvelopeId>): Promise<PurgeResult> {
    let purged = 0;
    for (const id of ids) {
      if (this.entries.delete(id)) purged += 1;
    }
    return { purged };
  }

  async purgeAll(opts: PurgeAllOptions = {}): Promise<PurgeResult> {
    const matched = this.matching(opts.filter ?? {});
    const limit = opts.limit ?? matched.length;
    const slice = matched.slice(0, Math.max(0, limit));
    let purged = 0;
    for (const entry of slice) {
      if (this.entries.delete(entry.envelope.id)) purged += 1;
    }
    return { purged };
  }

  // ---- internals -----------------------------------------------------------

  /** Apply filter to current entries; preserve insertion order. */
  private matching(filter: DLQFilter): DLQEntry<T>[] {
    const out: DLQEntry<T>[] = [];
    for (const entry of this.entries.values()) {
      if (filter.sinceMs !== undefined && entry.failedAtMs < filter.sinceMs) continue;
      if (filter.failureKindMatches && !filter.failureKindMatches.test(entry.lastError)) continue;
      out.push(entry);
    }
    return out;
  }

  /** Build a fresh envelope with attemptCount reset and lastAttemptAtMs cleared. */
  private resetAttempts(env: Envelope<T>): Envelope<T> {
    const { lastAttemptAtMs: _drop, ...rest } = env;
    return { ...rest, attemptCount: 0 };
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
