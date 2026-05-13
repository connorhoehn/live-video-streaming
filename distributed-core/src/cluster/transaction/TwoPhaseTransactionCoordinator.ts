/**
 * Two-phase commit (2PC) transaction coordinator.
 *
 * Complements the existing Calvin-style {@link TransactionCoordinator}:
 * consumers choose between the two based on workload characteristics.
 *
 * Calvin (deterministic, lock-free):
 *   - Best for high-throughput append-only or commutative workloads.
 *   - No abort/rollback; atomicity via deterministic apply order.
 *
 * TwoPhase (pessimistic, lock-based):
 *   - Best for low-contention workloads that need strict atomicity
 *     across partitions with condition checks (conditional writes,
 *     compare-and-swap).
 *   - Explicit prepare/commit/rollback lifecycle.
 *
 * Design choices:
 *
 *   - **Deadlock prevention via sorted lock ordering**: Partitions are
 *     always prepared in sorted `partitionId` order so concurrent
 *     transactions targeting overlapping partitions never deadlock.
 *
 *   - **Single timeout for the full transaction**: An AbortController +
 *     setTimeout covers both prepare and commit/rollback phases.
 *
 *   - **Idempotency via clientRequestToken**: Optional token enables
 *     exactly-once semantics for retried submissions.
 *
 *   - **Best-effort rollback**: Individual rollback failures are
 *     swallowed — partition-side lock timeouts provide the safety net.
 *
 * Metrics (when a registry is supplied):
 *
 *   - `2pc.submitted.total`    counter
 *   - `2pc.committed.total`    counter
 *   - `2pc.aborted.total`      counter
 *   - `2pc.timeout.total`      counter
 *   - `2pc.duration`           histogram (ms)
 *   - `2pc.partitions`         gauge (last transaction's partition count)
 */

import { CoreError } from '../../common/errors';
import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import type { IdempotencyStore } from './IdempotencyStore';
import { InMemoryIdempotencyStore } from './IdempotencyStore';
import type { PrepareResult, TwoPhaseTransactionExecutor } from './TwoPhaseTransactionExecutor';
import type { PartitionId, Transaction, TransactionId } from './types';

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

/** Base error for two-phase transaction failures. */
export class TwoPhaseTransactionError extends CoreError {
  constructor(code: string, message: string) {
    super(code, message);
  }
}


// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TwoPhaseTransactionCoordinatorOptions<TOp> {
  /** Consumer-supplied executor for prepare/commit/rollback. */
  readonly executor: TwoPhaseTransactionExecutor<TOp>;
  /** Per-op partition routing. */
  readonly partitionForOp: (op: TOp) => PartitionId;
  /** Optional metrics registry. */
  readonly metrics?: MetricsRegistry;
  /** Overall transaction timeout (prepare + commit/rollback). Default 30s. */
  readonly timeoutMs?: number;
  /** Idempotency window (TTL for cached results). Default 10min. */
  readonly idempotencyWindowMs?: number;
  /** Custom idempotency store. Defaults to InMemoryIdempotencyStore. */
  readonly idempotencyStore?: IdempotencyStore;
}

/**
 * A transaction submitted to the 2PC coordinator. Extends the base
 * Transaction with an optional idempotency token.
 */
export interface TwoPhaseTransaction<TOp> extends Transaction<TOp> {
  /** Client-supplied idempotency token. If set, results are cached and deduplicated. */
  readonly clientRequestToken?: string;
}

/**
 * Result of a 2PC transaction.
 */
export interface TwoPhaseTransactionResult {
  readonly id: TransactionId;
  readonly status: 'committed' | 'aborted' | 'timeout';
  readonly prepareResults: readonly PrepareResult[];
  readonly abortReason?: 'conflict' | 'condition-failed' | 'timeout' | 'prepare-error';
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

export class TwoPhaseTransactionCoordinator<TOp> {
  private readonly executor: TwoPhaseTransactionExecutor<TOp>;
  private readonly partitionForOp: (op: TOp) => PartitionId;
  private readonly metrics?: MetricsRegistry;
  private readonly timeoutMs: number;
  private readonly idempotencyWindowMs: number;
  private readonly idempotencyStore: IdempotencyStore;

  constructor(opts: TwoPhaseTransactionCoordinatorOptions<TOp>) {
    this.executor = opts.executor;
    this.partitionForOp = opts.partitionForOp;
    this.metrics = opts.metrics;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.idempotencyWindowMs = opts.idempotencyWindowMs ?? 600_000;
    this.idempotencyStore = opts.idempotencyStore ?? new InMemoryIdempotencyStore();
  }

  /**
   * Submit a 2PC transaction. Returns once the transaction reaches a
   * terminal state (committed, aborted, or timeout).
   */
  async submit(tx: TwoPhaseTransaction<TOp>): Promise<TwoPhaseTransactionResult> {
    const startedAtMs = Date.now();

    this.metrics
      ?.counter('2pc.submitted.total', undefined, 'Total 2PC transactions submitted')
      .inc();

    // 1. Idempotency check
    if (tx.clientRequestToken) {
      const cached = await this.idempotencyStore.get(tx.clientRequestToken);
      if (cached) return cached;
    }

    // 2. Group ops by partition
    const opsByPartition = new Map<PartitionId, TOp[]>();
    for (const op of tx.ops) {
      const pid = this.partitionForOp(op);
      let bucket = opsByPartition.get(pid);
      if (!bucket) {
        bucket = [];
        opsByPartition.set(pid, bucket);
      }
      bucket.push(op);
    }

    // Sort partitions for deterministic lock ordering (deadlock prevention)
    const sortedPartitions = [...opsByPartition.keys()].sort();

    this.metrics
      ?.gauge('2pc.partitions', undefined, 'Partition count of the most recent 2PC transaction')
      .set(sortedPartitions.length);

    // 3. Set up timeout
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }

    try {
      const result = await this.executeTransaction(
        tx,
        opsByPartition,
        sortedPartitions,
        controller.signal,
        () => timedOut,
      );

      // Record metrics
      this.recordMetrics(result, startedAtMs);

      // Store in idempotency cache
      if (tx.clientRequestToken) {
        await this.idempotencyStore.put(
          tx.clientRequestToken,
          result,
          this.idempotencyWindowMs,
        );
      }

      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  private async executeTransaction(
    tx: TwoPhaseTransaction<TOp>,
    opsByPartition: Map<PartitionId, TOp[]>,
    sortedPartitions: PartitionId[],
    signal: AbortSignal,
    isTimedOut: () => boolean,
  ): Promise<TwoPhaseTransactionResult> {
    // --- PREPARE PHASE ---
    const prepareResults: PrepareResult[] = [];
    let abortReason: TwoPhaseTransactionResult['abortReason'];

    // Prepare in sorted order (deterministic lock ordering for deadlock
    // prevention). Each prepare is raced against the abort signal so a
    // hanging executor.prepare does not block the coordinator forever.
    for (const pid of sortedPartitions) {
      if (signal.aborted || isTimedOut()) {
        abortReason = 'timeout';
        break;
      }

      try {
        const result = await this.raceAbort(
          this.executor.prepare(pid, opsByPartition.get(pid)!),
          signal,
        );
        prepareResults.push(result);

        if (result.status === 'conflict') {
          abortReason = 'conflict';
          break;
        }
        if (result.status === 'condition-failed') {
          abortReason = 'condition-failed';
          break;
        }
      } catch {
        // Prepare threw or was aborted — treat as appropriate
        if (isTimedOut()) {
          abortReason = 'timeout';
        } else {
          prepareResults.push({ partitionId: pid, status: 'conflict' });
          abortReason = 'prepare-error';
        }
        break;
      }
    }

    // Check timeout after prepare loop
    if (!abortReason && isTimedOut()) {
      abortReason = 'timeout';
    }

    // --- DECISION ---
    if (abortReason) {
      // ROLLBACK: rollback all partitions that returned 'prepared'
      await this.rollbackPrepared(prepareResults);

      const status: TwoPhaseTransactionResult['status'] =
        abortReason === 'timeout' ? 'timeout' : 'aborted';

      return {
        id: tx.id,
        status,
        prepareResults,
        abortReason,
      };
    }

    // --- COMMIT PHASE ---
    const commitPromises = prepareResults
      .filter((r) => r.status === 'prepared' && r.lockToken)
      .map(async (r) => {
        try {
          await this.executor.commit(r.partitionId, r.lockToken!);
        } catch {
          // Commit failure is critical — but do NOT rollback already-
          // committed partitions. Lock timeouts are the safety net for
          // partitions stuck in prepared state.
        }
      });

    await Promise.all(commitPromises);

    // Even if some commits fail, the transaction decision was "commit".
    // The in-doubt partitions will resolve via lock timeout.
    return {
      id: tx.id,
      status: 'committed',
      prepareResults,
    };
  }

  /**
   * Best-effort rollback of all partitions that returned 'prepared'.
   * Individual failures are swallowed.
   */
  private async rollbackPrepared(prepareResults: readonly PrepareResult[]): Promise<void> {
    const rollbackPromises = prepareResults
      .filter((r) => r.status === 'prepared' && r.lockToken)
      .map(async (r) => {
        try {
          await this.executor.rollback(r.partitionId, r.lockToken!);
        } catch {
          // Swallowed — best-effort. Lock timeouts are the safety net.
        }
      });

    await Promise.all(rollbackPromises);
  }

  /**
   * Race a promise against the abort signal. Resolves/rejects with
   * the original promise outcome, OR rejects with an abort error if
   * the signal fires first.
   */
  private raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private recordMetrics(result: TwoPhaseTransactionResult, startedAtMs: number): void {
    if (!this.metrics) return;

    switch (result.status) {
      case 'committed':
        this.metrics
          .counter('2pc.committed.total', undefined, 'Total 2PC transactions committed')
          .inc();
        break;
      case 'aborted':
        this.metrics
          .counter('2pc.aborted.total', undefined, 'Total 2PC transactions aborted')
          .inc();
        break;
      case 'timeout':
        this.metrics
          .counter('2pc.timeout.total', undefined, 'Total 2PC transactions timed out')
          .inc();
        break;
    }

    this.metrics
      .histogram('2pc.duration', undefined, undefined, '2PC transaction duration (ms)')
      .observe(Date.now() - startedAtMs);
  }
}
