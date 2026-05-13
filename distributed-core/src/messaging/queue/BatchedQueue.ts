/**
 * Batched send/receive primitives (T3 / library-expansion-3).
 *
 * The current job-queue pattern (`docs/patterns/job-queue.md`) proposes
 * one `enqueue` command per message and one `lease` command per dequeue.
 * Under high throughput, this means N consensus rounds for N messages.
 * Amortizing N → 1 round materially changes the throughput ceiling.
 *
 * The library does NOT ship a queue state machine — every consumer
 * builds their own — so T3 ships:
 *
 *   1. The `BatchedQueue<T, L>` structural contract: enqueueBatch /
 *      leaseBatch / completeBatch / nackBatch. Consumers' Raft state
 *      machines implement the contract by collapsing N items into one
 *      command per call.
 *
 *   2. Standard result shapes: `BatchEnqueueResult` (per-item accept /
 *      fail with index alignment), `BatchLeaseOptions`, `BatchCompleteResult`.
 *
 *   3. Helper `batchEnqueueViaSink(sink, envs)` for consumers that don't
 *      yet support real Raft batching — calls a single-item sink per-item
 *      with per-item success/fail tracking. No amortization, but a clean
 *      surface that swaps in once a real batched impl lands.
 *
 *   4. Reference `InMemoryBatchedQueue<T>` — a straightforward in-memory
 *      queue with batched semantics. Useful for tests of higher-level
 *      primitives (Subscriber, etc.) without consumers reimplementing
 *      a queue mock. Composes cleanly with the structural
 *      `SubscribableQueue<T, L>` from T8.
 *
 * Per-item semantics (enqueueBatch returns `accepted` + `failed` arrays
 * with `index` aligned to the input order) match SQS `SendMessageBatch`.
 * Consumers wanting all-or-nothing transactional semantics decorate the
 * BatchedQueue (reject the call if any item fails validation up-front).
 *
 * The reference impl deliberately has no failure modes during enqueue
 * (in-memory push). The result-shape `failed` array exists for the
 * contract — a Raft-backed impl can populate it on Raft-entry-too-large
 * or schema rejection.
 */

import type { Envelope, EnvelopeId } from '../envelope/Envelope';
import type { ProducerSink } from './IdempotentProducer';
import type { SubscribableQueue, SubscriberLease } from './Subscriber';

// =============================================================================
// Standard result shapes
// =============================================================================

/** Per-item batch enqueue outcome — `index` aligned to input array. */
export interface BatchEnqueueResult {
  readonly accepted: ReadonlyArray<{ index: number; id: EnvelopeId }>;
  readonly failed: ReadonlyArray<{ index: number; id: EnvelopeId; reason: string }>;
}

/** Per-item batch complete (ack) outcome. */
export interface BatchCompleteResult {
  /** ids successfully completed (acked + removed). */
  readonly completed: ReadonlyArray<EnvelopeId>;
  /** ids that could not be completed (not in flight, lease mismatch, etc.). */
  readonly failed: ReadonlyArray<{ id: EnvelopeId; reason: string }>;
}

/** Options for `BatchedQueue.leaseBatch`. */
export interface BatchLeaseOptions {
  /** Cap on lease count for this call. */
  maxMessages: number;
  /** Lease duration (ms) for each acquired item. */
  durationMs: number;
  /** Wall-clock for deterministic state-machine apply. */
  nowMs: number;
}

/** Options for `BatchedQueue.nackBatch`. */
export interface BatchNackOptions {
  /** True (default): items return to pending. False: caller's queue routes to DLQ. */
  retry?: boolean;
}

/**
 * Single-lease shape produced by `leaseBatch`. Conforms to T8's
 * `SubscriberLease<T>` so a `BatchedQueue<T, L>` can be adapted to a
 * `SubscribableQueue<T, L>` (single-item ack/nack) for consumers using
 * the streaming subscriber.
 */
export interface BatchLease<T> extends SubscriberLease<T> {
  readonly envelope: Envelope<T>;
  readonly workerId: string;
  readonly leasedAtMs: number;
  readonly leaseExpiresAtMs: number;
  readonly attemptCount: number;
}

// =============================================================================
// BatchedQueue contract
// =============================================================================

/**
 * Batched queue contract. A `BatchedQueue<T, L>` collapses N item-shaped
 * operations into 1 (consensus) round.
 */
export interface BatchedQueue<T, L extends BatchLease<T> = BatchLease<T>> {
  /**
   * Insert a batch of envelopes. Per-item success/failure tracked via
   * `BatchEnqueueResult`. Library does not enforce a max batch size —
   * consumers wrap with their own size cap if needed.
   */
  enqueueBatch(envs: ReadonlyArray<Envelope<T>>): Promise<BatchEnqueueResult>;

  /**
   * Acquire up to `maxMessages` leases in a single round. Returns the
   * leases acquired (possibly fewer than requested if pending is short).
   */
  leaseBatch(workerId: string, opts: BatchLeaseOptions): Promise<ReadonlyArray<L>>;

  /** Complete a batch of leases (success path). Per-item failures returned. */
  completeBatch(leases: ReadonlyArray<L>): Promise<BatchCompleteResult>;

  /** Nack a batch of leases (failure path). retry=true returns to pending. */
  nackBatch(leases: ReadonlyArray<L>, opts?: BatchNackOptions): Promise<BatchCompleteResult>;

  /**
   * Inspect pending messages without leasing them. Optionally filter by predicate.
   * Used for maintenance operations like retention sweeping, metrics collection, etc.
   * Returns a shallow copy — does not expose internal array for mutation.
   */
  inspectPending(filter?: (env: Envelope<T>) => boolean): Envelope<T>[];
}

// =============================================================================
// batchEnqueueViaSink helper
// =============================================================================

/**
 * Per-item batched enqueue over a single-item `ProducerSink<T>`. No
 * amortization (calls sink once per item) but produces a
 * `BatchEnqueueResult` so consumers get a uniform interface even before
 * a real batched impl is available.
 */
export async function batchEnqueueViaSink<T>(
  sink: ProducerSink<T>,
  envs: ReadonlyArray<Envelope<T>>,
): Promise<BatchEnqueueResult> {
  const accepted: { index: number; id: EnvelopeId }[] = [];
  const failed: { index: number; id: EnvelopeId; reason: string }[] = [];
  for (let i = 0; i < envs.length; i++) {
    const env = envs[i];
    try {
      await sink.enqueue(env);
      accepted.push({ index: i, id: env.id });
    } catch (err: unknown) {
      failed.push({ index: i, id: env.id, reason: errorMessage(err) });
    }
  }
  return { accepted, failed };
}

// =============================================================================
// Reference impl
// =============================================================================

/** Options for `InMemoryBatchedQueue`. */
export interface InMemoryBatchedQueueOptions {
  /** Clock injection. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Auto-sweep expired leases. When enabled, a timer checks
   * `leaseExpiresAtMs < now` at the configured interval and returns
   * expired leases to the pending queue (SQS visibility timeout semantics).
   */
  autoSweep?: {
    enabled: boolean;
    intervalMs: number;
  };
}

/**
 * Reference `BatchedQueue<T>` over an in-memory pending FIFO + inflight
 * map. Useful as a queue mock for higher-level primitive tests
 * (Subscriber, etc.). Has no failure modes during enqueue; the result
 * shape's `failed` array is therefore always empty here — a Raft-backed
 * impl can populate it on entry-size / schema rejection.
 *
 * Conforms to `BatchedQueue<T, BatchLease<T>>`. A
 * `SubscribableQueue<T, BatchLease<T>>` adapter is provided via
 * `asSubscribableQueue()` so callers can plug it into T8's Subscriber.
 */
export class InMemoryBatchedQueue<T> implements BatchedQueue<T, BatchLease<T>> {
  private readonly pending: Envelope<T>[] = [];
  private readonly inflight = new Map<EnvelopeId, BatchLease<T>>();
  private readonly nowFn: () => number;
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(opts: InMemoryBatchedQueueOptions = {}) {
    this.nowFn = opts.now ?? Date.now;
    if (opts.autoSweep?.enabled) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpiredLeases();
      }, opts.autoSweep.intervalMs);
    }
  }

  // ---- BatchedQueue surface -----------------------------------------------

  async enqueueBatch(envs: ReadonlyArray<Envelope<T>>): Promise<BatchEnqueueResult> {
    const accepted: { index: number; id: EnvelopeId }[] = [];
    for (let i = 0; i < envs.length; i++) {
      this.pending.push(envs[i]);
      accepted.push({ index: i, id: envs[i].id });
    }
    return { accepted, failed: [] };
  }

  async leaseBatch(
    workerId: string,
    opts: BatchLeaseOptions,
  ): Promise<ReadonlyArray<BatchLease<T>>> {
    const limit = Math.min(Math.max(0, opts.maxMessages), this.pending.length);
    const out: BatchLease<T>[] = [];
    for (let i = 0; i < limit; i++) {
      const env = this.pending.shift();
      if (!env) break;
      const lease: BatchLease<T> = {
        envelope: env,
        workerId,
        leasedAtMs: opts.nowMs,
        leaseExpiresAtMs: opts.nowMs + opts.durationMs,
        attemptCount: env.attemptCount,
      };
      this.inflight.set(env.id, lease);
      out.push(lease);
    }
    return out;
  }

  async completeBatch(
    leases: ReadonlyArray<BatchLease<T>>,
  ): Promise<BatchCompleteResult> {
    const completed: EnvelopeId[] = [];
    const failed: { id: EnvelopeId; reason: string }[] = [];
    for (const lease of leases) {
      const held = this.inflight.get(lease.envelope.id);
      if (!held) {
        failed.push({ id: lease.envelope.id, reason: 'not-in-flight' });
        continue;
      }
      if (held.workerId !== lease.workerId) {
        failed.push({ id: lease.envelope.id, reason: 'lease-worker-mismatch' });
        continue;
      }
      this.inflight.delete(lease.envelope.id);
      completed.push(lease.envelope.id);
    }
    return { completed, failed };
  }

  async nackBatch(
    leases: ReadonlyArray<BatchLease<T>>,
    opts: BatchNackOptions = {},
  ): Promise<BatchCompleteResult> {
    const retry = opts.retry ?? true;
    const completed: EnvelopeId[] = [];
    const failed: { id: EnvelopeId; reason: string }[] = [];
    for (const lease of leases) {
      const held = this.inflight.get(lease.envelope.id);
      if (!held) {
        failed.push({ id: lease.envelope.id, reason: 'not-in-flight' });
        continue;
      }
      if (held.workerId !== lease.workerId) {
        failed.push({ id: lease.envelope.id, reason: 'lease-worker-mismatch' });
        continue;
      }
      this.inflight.delete(lease.envelope.id);
      if (retry) {
        // Return to head of queue so retry preserves rough ordering.
        this.pending.unshift(lease.envelope);
      }
      // retry=false: drop. Consumer wires their own DLQ via T9 if they
      // want the dropped item retained.
      completed.push(lease.envelope.id);
    }
    return { completed, failed };
  }

  /**
   * Sweep expired leases (leaseExpiresAtMs < now) back to the pending queue.
   * Returns the count of swept leases. Increments `attemptCount` on each
   * swept envelope (matches SQS `ApproximateReceiveCount`).
   */
  async sweepExpiredLeases(nowMs?: number): Promise<number> {
    const now = nowMs ?? this.nowFn();
    const expired: BatchLease<T>[] = [];
    for (const [id, lease] of this.inflight.entries()) {
      if (lease.leaseExpiresAtMs < now) {
        expired.push(lease);
        this.inflight.delete(id);
      }
    }
    for (const lease of expired) {
      const env = lease.envelope;
      const retried: Envelope<T> = {
        ...env,
        attemptCount: env.attemptCount + 1,
      };
      this.pending.unshift(retried);
    }
    return expired.length;
  }

  /** Stop auto-sweep timer if running. */
  destroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  // ---- diagnostics --------------------------------------------------------

  pendingCount(): number {
    return this.pending.length;
  }

  inflightCount(): number {
    return this.inflight.size;
  }

  inspectPending(filter?: (env: Envelope<T>) => boolean): Envelope<T>[] {
    if (!filter) {
      // Return shallow copy of entire pending array
      return [...this.pending];
    }
    // Return filtered shallow copy
    return this.pending.filter(filter);
  }

  // ---- adapter to T8 SubscribableQueue ------------------------------------

  /**
   * Adapt this batched queue to T8's `SubscribableQueue<T, BatchLease<T>>`
   * shape (single-item receive/ack/nack). Sleep-based polling fallback —
   * for production long-polling, wire a Notifier (T5) instead.
   */
  asSubscribableQueue(): SubscribableQueue<T, BatchLease<T>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- capture for closure
    const queue = this;
    return {
      async receive(workerId, opts) {
        const start = queue.nowFn();

        // eslint-disable-next-line no-constant-condition -- polling loop with timeout check
        while (true) {
          const leases = await queue.leaseBatch(workerId, {
            maxMessages: 1,
            durationMs: opts.visibilityMs,
            nowMs: queue.nowFn(),
          });
          if (leases.length > 0) return leases[0];
          if (queue.nowFn() - start >= opts.timeoutMs) return null;
          await new Promise((r) => setTimeout(r, 5));
        }
      },
      async ack(lease) {
        const result = await queue.completeBatch([lease]);
        if (result.failed.length > 0) {
          throw new Error(`ack failed: ${result.failed[0].reason}`);
        }
      },
      async nack(lease, nackOpts) {
        const result = await queue.nackBatch([lease], { retry: nackOpts?.retry });
        if (result.failed.length > 0) {
          throw new Error(`nack failed: ${result.failed[0].reason}`);
        }
      },
    };
  }
}

// =============================================================================
// internals
// =============================================================================

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
