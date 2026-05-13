/**
 * Queue inspection primitives (T13 / library-expansion-3).
 *
 * Operator-grade introspection over queue-shaped state. The library does
 * NOT ship a queue state machine — every consumer rolls their own — so
 * these primitives compose over *structural* shapes (the consumer's
 * pending/inflight/DLQ collections) rather than coupling to a specific
 * implementation.
 *
 * Shipped here:
 *
 *   1. Pure helper functions — sync, deterministic, side-effect-free:
 *        paginatePending(pending, opts) → Page<Envelope<T>>
 *        findStuckLeases(leases, opts) → readonly L[]
 *        summarizeQueue({ pending, inflight, dlq, nowMs }) → QueueSummary
 *        aggregateFailures(dlq, opts) → FailureSummary
 *        redactPage(page, redactor) → Page<Envelope<T>>
 *
 *   2. The QueueInspector<T, L> interface — the consumer-facing async
 *      surface that hides whether reads are linearizable (Raft propose)
 *      or local-stale (read directly from the local state machine). The
 *      library does NOT make that policy choice — the consumer wires it
 *      when they construct their own QueueInspector implementation.
 *
 *   3. InMemoryQueueInspector<T, L, D> — reference implementation that
 *      adapts sync state-providers (callbacks returning the current
 *      pending / inflight / DLQ collections) into the QueueInspector
 *      contract. Useful for in-process consumers, tests, and as a
 *      template for distributed implementations.
 *
 * Design notes:
 *  - All helpers take an explicit `nowMs` rather than reading a clock.
 *    This keeps them deterministic (Raft-friendly: a snapshot taken with
 *    the same inputs gives the same output across replicas).
 *  - Pagination uses an opaque cursor — the id of the last envelope on
 *    the previous page. Stable across reads as long as the underlying
 *    pending array is append-only (typical for queue state machines).
 *    A cursor referencing an unknown id resolves to an empty page with
 *    a null nextCursor (i.e. "scan ended" — caller's read drifted past
 *    the cursor's position via compaction).
 *  - Body redaction is opt-in via a `Redactor<T>` callback. Consumers
 *    handling PII / LLM prompts / tenant data wire it; the library does
 *    not enforce a default redaction.
 *  - Stuck-lease detection: a lease is "stuck" iff `nowMs - leasedAtMs
 *    >= thresholdMs`. Note this is independent of `leaseExpiresAtMs` —
 *    a lease that is past expiration but only by a few ms is not "stuck"
 *    in the operational sense; "stuck" surfaces handlers that have been
 *    holding work too long, irrespective of visibility-timeout policy.
 *  - The library does NOT ship an HTTP/CLI surface. Consumers wrap the
 *    QueueInspector behind their own admin endpoint per their auth /
 *    routing conventions.
 */

import type { Envelope, EnvelopeId } from '../envelope/Envelope';

// =============================================================================
// Shape contracts (structural — consumers' types satisfy by conformance)
// =============================================================================

/**
 * Minimum lease shape the inspector primitives need. Consumers' richer
 * lease types satisfy this structurally.
 */
export interface LeaseLike<T> {
  readonly envelope: Envelope<T>;
  readonly workerId: string;
  readonly leasedAtMs: number;
  readonly leaseExpiresAtMs: number;
}

/**
 * Minimum DLQ-entry shape the inspector primitives need. Consumers'
 * richer DLQ types satisfy this structurally.
 */
export interface DLQEntryLike<T> {
  readonly envelope: Envelope<T>;
  readonly lastError: string;
  readonly failedAtMs: number;
  readonly totalAttempts: number;
}

/**
 * Body redaction hook. Receives a fully-populated envelope; returns a
 * cleaned-up version for operator display. Pure and synchronous.
 */
export type Redactor<T> = (env: Envelope<T>) => Envelope<T>;

// =============================================================================
// Page shape
// =============================================================================

/**
 * Generic paged result. `nextCursor` is null when the underlying scan
 * has reached the end.
 */
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

// =============================================================================
// Summary shapes
// =============================================================================

/** One row of the per-error-class failure breakdown. */
export interface FailureSummaryEntry {
  /** Error class label (best-effort heuristic from `lastError`). */
  readonly errorClass: string;
  /** How many DLQ entries match this class. */
  readonly count: number;
  /** Most-recent `failedAtMs` across this class. */
  readonly lastSeenMs: number;
}

/** Aggregate failure rollup, optionally bounded to a `since` window. */
export interface FailureSummary {
  /** Total DLQ entries in scope (after filtering). */
  readonly total: number;
  /** Breakdown rows, sorted by `count` descending then `errorClass` ascending. */
  readonly breakdown: ReadonlyArray<FailureSummaryEntry>;
  /** `since` filter that was applied; null when no filter was supplied. */
  readonly windowSinceMs: number | null;
}

/** Aggregate queue snapshot. */
export interface QueueSummary {
  /** Pending (not-yet-leased) message count. */
  readonly pending: number;
  /** In-flight (leased) message count. */
  readonly inflight: number;
  /** DLQ entry count. */
  readonly failed: number;
  /**
   * Age of the oldest pending message (`nowMs - oldest.enqueuedAtMs`).
   * Null when no pending messages.
   */
  readonly oldestPendingAgeMs: number | null;
  /** Per-error-class DLQ breakdown. */
  readonly failureBreakdown: ReadonlyArray<FailureSummaryEntry>;
}

// =============================================================================
// Pure helpers
// =============================================================================

/** Options for `paginatePending`. */
export interface PaginatePendingOptions {
  /** Max items to return. Defaults to 50. Clamped to >= 0. */
  limit?: number;
  /**
   * Opaque cursor (envelope id) from a prior page's `nextCursor`. When
   * supplied, the page begins at the entry immediately AFTER the given
   * id. An unknown id yields an empty page with null nextCursor.
   */
  cursor?: string;
}

/**
 * Slice a pending array into a page + opaque cursor. Pure; deterministic.
 */
export function paginatePending<T>(
  pending: ReadonlyArray<Envelope<T>>,
  opts: PaginatePendingOptions = {},
): Page<Envelope<T>> {
  const limit = Math.max(0, opts.limit ?? 50);
  if (limit === 0) return { items: [], nextCursor: null };

  let startIdx = 0;
  if (opts.cursor !== undefined) {
    const idx = pending.findIndex((e) => e.id === opts.cursor);
    if (idx === -1) return { items: [], nextCursor: null };
    startIdx = idx + 1;
  }

  const slice = pending.slice(startIdx, startIdx + limit);
  const reachedEnd = startIdx + slice.length >= pending.length;
  const nextCursor = !reachedEnd && slice.length > 0
    ? slice[slice.length - 1].id
    : null;

  return { items: slice, nextCursor };
}

/** Find a single pending entry by id. Returns null on miss. */
export function peekPending<T>(
  pending: ReadonlyArray<Envelope<T>>,
  id: EnvelopeId,
): Envelope<T> | null {
  for (const e of pending) {
    if (e.id === id) return e;
  }
  return null;
}

/** Options for `findStuckLeases`. */
export interface FindStuckLeasesOptions {
  /** Threshold (ms): leases held this long or longer count as stuck. */
  thresholdMs: number;
  /** Wall clock for comparison (ms epoch). */
  nowMs: number;
}

/**
 * Find leases held longer than `thresholdMs`. Pure; deterministic.
 *
 * "Stuck" is defined relative to `leasedAtMs`, NOT `leaseExpiresAtMs`.
 * This surfaces handlers that have been holding work too long regardless
 * of the queue's visibility-timeout policy.
 */
export function findStuckLeases<L extends { leasedAtMs: number }>(
  leases: ReadonlyArray<L>,
  opts: FindStuckLeasesOptions,
): readonly L[] {
  return leases.filter((l) => opts.nowMs - l.leasedAtMs >= opts.thresholdMs);
}

/** Inputs for `summarizeQueue`. */
export interface SummarizeQueueArgs<
  T,
  L extends LeaseLike<T>,
  D extends DLQEntryLike<T>,
> {
  pending: ReadonlyArray<Envelope<T>>;
  inflight: ReadonlyArray<L>;
  dlq: ReadonlyArray<D>;
  nowMs: number;
}

/**
 * Build a `QueueSummary` snapshot. Pure; deterministic.
 */
export function summarizeQueue<
  T,
  L extends LeaseLike<T>,
  D extends DLQEntryLike<T>,
>(args: SummarizeQueueArgs<T, L, D>): QueueSummary {
  const pendingCount = args.pending.length;
  const inflightCount = args.inflight.length;
  const failedCount = args.dlq.length;

  let oldestEnqueuedAtMs: number | null = null;
  for (const env of args.pending) {
    if (oldestEnqueuedAtMs === null || env.enqueuedAtMs < oldestEnqueuedAtMs) {
      oldestEnqueuedAtMs = env.enqueuedAtMs;
    }
  }
  const oldestPendingAgeMs =
    oldestEnqueuedAtMs === null ? null : args.nowMs - oldestEnqueuedAtMs;

  const failureBreakdown = aggregateFailures(args.dlq).breakdown;

  return {
    pending: pendingCount,
    inflight: inflightCount,
    failed: failedCount,
    oldestPendingAgeMs,
    failureBreakdown,
  };
}

/** Options for `aggregateFailures`. */
export interface AggregateFailuresOptions {
  /**
   * Lower-bound filter (inclusive) on `failedAtMs`. Entries failed before
   * this point are excluded.
   */
  sinceMs?: number;
}

/**
 * Roll up a DLQ array into a `FailureSummary`. Pure; deterministic.
 */
export function aggregateFailures<D extends { lastError: string; failedAtMs: number }>(
  dlq: ReadonlyArray<D>,
  opts: AggregateFailuresOptions = {},
): FailureSummary {
  const sinceMs = opts.sinceMs;
  const filtered = sinceMs !== undefined
    ? dlq.filter((d) => d.failedAtMs >= sinceMs)
    : dlq;

  const byClass = new Map<string, { count: number; lastSeenMs: number }>();
  for (const entry of filtered) {
    const key = errorClassOf(entry.lastError);
    const prev = byClass.get(key);
    if (prev === undefined) {
      byClass.set(key, { count: 1, lastSeenMs: entry.failedAtMs });
    } else {
      prev.count += 1;
      if (entry.failedAtMs > prev.lastSeenMs) prev.lastSeenMs = entry.failedAtMs;
    }
  }

  const breakdown: FailureSummaryEntry[] = [];
  for (const [errorClass, v] of byClass) {
    breakdown.push({ errorClass, count: v.count, lastSeenMs: v.lastSeenMs });
  }
  breakdown.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.errorClass.localeCompare(b.errorClass);
  });

  return {
    total: filtered.length,
    breakdown,
    windowSinceMs: sinceMs ?? null,
  };
}

/**
 * Heuristic error-class extraction.
 *
 *   "TimeoutError: timed out after 30s"  → "TimeoutError"
 *   "ECONNREFUSED 127.0.0.1:6379"        → "ECONNREFUSED 127.0.0.1:6379"  (no `:` boundary)
 *   "..."                                → first 80 chars (bounded for cardinality)
 *
 * This keeps the breakdown rows finite-cardinality without forcing a
 * specific error-shape contract on consumers.
 */
function errorClassOf(msg: string): string {
  const i = msg.indexOf(':');
  if (i > 0 && i <= 80) {
    const head = msg.slice(0, i).trim();
    if (head.length > 0) return head;
  }
  return msg.length <= 80 ? msg : msg.slice(0, 80);
}

/** Apply a redactor to every item in a page. Pure. */
export function redactPage<T>(
  page: Page<Envelope<T>>,
  redactor?: Redactor<T>,
): Page<Envelope<T>> {
  if (!redactor) return page;
  return {
    items: page.items.map(redactor),
    nextCursor: page.nextCursor,
  };
}

// =============================================================================
// QueueInspector contract + reference impl
// =============================================================================

/** Options for `QueueInspector.listPending`. */
export interface ListPendingOptions {
  limit?: number;
  cursor?: string;
}

/** Options for `QueueInspector.listInflight`. */
export interface ListInflightOptions {
  limit?: number;
}

/** Options for `QueueInspector.stuckLeases`. */
export interface StuckLeasesOptions {
  thresholdMs: number;
}

/** Options for `QueueInspector.failureSummary`. */
export interface FailureSummaryOptions {
  sinceMs?: number;
}

/**
 * Operator-facing introspection contract. Implementations decide read
 * consistency (linearizable propose-through-Raft vs local-stale read).
 * Default expectation per the design notes: local-stale, opt-in
 * linearizable. Library does not enforce.
 */
export interface QueueInspector<T, L extends LeaseLike<T> = LeaseLike<T>> {
  listPending(opts?: ListPendingOptions): Promise<Page<Envelope<T>>>;
  peekPending(id: EnvelopeId): Promise<Envelope<T> | null>;
  listInflight(opts?: ListInflightOptions): Promise<readonly L[]>;
  stuckLeases(opts: StuckLeasesOptions): Promise<readonly L[]>;
  summary(): Promise<QueueSummary>;
  failureSummary(opts?: FailureSummaryOptions): Promise<FailureSummary>;
}

/**
 * State-providers bag for `InMemoryQueueInspector`. Each provider is
 * called fresh on every inspector method so the inspector always sees
 * the current state.
 */
export interface QueueStateProviders<
  T,
  L extends LeaseLike<T>,
  D extends DLQEntryLike<T>,
> {
  pending: () => ReadonlyArray<Envelope<T>>;
  inflight: () => ReadonlyArray<L>;
  dlq: () => ReadonlyArray<D>;
  /** Defaults to `Date.now`. */
  now?: () => number;
  /** Optional redaction hook for body fields exposed to operators. */
  redactor?: Redactor<T>;
}

/**
 * Reference `QueueInspector` over sync state providers. Suitable for
 * in-process consumers, tests, and as a template for distributed
 * implementations (which would substitute their own async providers).
 */
export class InMemoryQueueInspector<
  T,
  L extends LeaseLike<T> = LeaseLike<T>,
  D extends DLQEntryLike<T> = DLQEntryLike<T>,
> implements QueueInspector<T, L> {
  private readonly providers: QueueStateProviders<T, L, D>;
  private readonly now: () => number;

  constructor(providers: QueueStateProviders<T, L, D>) {
    this.providers = providers;
    this.now = providers.now ?? Date.now;
  }

  async listPending(opts: ListPendingOptions = {}): Promise<Page<Envelope<T>>> {
    const page = paginatePending(this.providers.pending(), opts);
    return redactPage(page, this.providers.redactor);
  }

  async peekPending(id: EnvelopeId): Promise<Envelope<T> | null> {
    const found = peekPending(this.providers.pending(), id);
    if (found === null) return null;
    return this.providers.redactor ? this.providers.redactor(found) : found;
  }

  async listInflight(opts: ListInflightOptions = {}): Promise<readonly L[]> {
    const all = this.providers.inflight();
    const limit = Math.max(0, opts.limit ?? 50);
    return limit === 0 ? [] : all.slice(0, limit);
  }

  async stuckLeases(opts: StuckLeasesOptions): Promise<readonly L[]> {
    return findStuckLeases(this.providers.inflight(), {
      thresholdMs: opts.thresholdMs,
      nowMs: this.now(),
    });
  }

  async summary(): Promise<QueueSummary> {
    return summarizeQueue({
      pending: this.providers.pending(),
      inflight: this.providers.inflight(),
      dlq: this.providers.dlq(),
      nowMs: this.now(),
    });
  }

  async failureSummary(opts: FailureSummaryOptions = {}): Promise<FailureSummary> {
    return aggregateFailures(this.providers.dlq(), { sinceMs: opts.sinceMs });
  }
}
