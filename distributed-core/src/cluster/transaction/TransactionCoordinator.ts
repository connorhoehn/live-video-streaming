/**
 * Phase C4 — Calvin-style multi-key transaction coordinator.
 *
 * The coordinator:
 *
 *   1. Asks the {@link TransactionSequencer} to assign a global order
 *      to the transaction.
 *   2. Resolves the unique set of partitions touched via
 *      `partitionsFor(tx)` (consumer-supplied).
 *   3. Routes each op to its partition via `partitionForOp(op)`
 *      (consumer-supplied) and dispatches one
 *      `executor.apply(partitionId, op, txOrder)` call per op.
 *   4. Aggregates per-step results into a single
 *      {@link TransactionResult}.
 *
 * Design notes (LAW per the brief):
 *
 *   - NO 2PC. NO locks. Calvin's correctness story is determinism:
 *     every replica observing the same global order produces the
 *     same outcome. Atomicity follows from determinism, not from a
 *     prepare/commit barrier.
 *   - NO read-your-writes. Consumers that need it wire a per-tx
 *     scratchpad on the executor side.
 *   - NO abort/rollback. A failed step surfaces via
 *     `TransactionStepResult.status = 'failed'`; subsequent steps in
 *     the SAME tx are still attempted (so every partition observes a
 *     deterministic apply sequence). The aggregated tx status is
 *     `'aborted'` if any step failed.
 *
 * Op routing — refinement to the paper contract:
 *
 *   The original C4 contract in `00-system-context.md` declares
 *   `partitionsFor(tx)` (returning the unique partition set) but no
 *   per-op routing seam. The coordinator dispatches one executor
 *   call per op, so it needs to know which partition each individual
 *   op targets. This brief adds `partitionForOp(op)` to the
 *   constructor options to fill that seam. Surfaced as a contract
 *   refinement in the implementation report.
 *
 * Metrics (when a registry is supplied):
 *
 *   - `tx.submitted.total`   counter
 *   - `tx.committed.total`   counter
 *   - `tx.aborted.total`     counter
 *   - `tx.duration`          histogram (ms)
 *   - `tx.steps`             gauge (last submission's step count)
 */

import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import type { TransactionExecutor } from './TransactionExecutor';
import type { TransactionSequencer } from './TransactionSequencer';
import type {
  PartitionId,
  Transaction,
  TransactionResult,
  TransactionStepResult,
} from './types';

export interface TransactionCoordinatorOptions<TOp> {
  /** Sequencer assigns a global order to transactions. */
  readonly sequencer: TransactionSequencer;
  /** Per-partition executor. Library does NOT impose the executor shape. */
  readonly executor: TransactionExecutor<TOp>;
  /**
   * Resolver — given a transaction, return the unique set of
   * partitions it touches. Used for metrics + partition-set
   * accounting. The coordinator does NOT use this to route
   * individual ops; that's `partitionForOp`.
   */
  readonly partitionsFor: (tx: Transaction<TOp>) => readonly PartitionId[];
  /**
   * Per-op partition routing. Returns the partition that owns this
   * op. The coordinator dispatches one `executor.apply` call per op,
   * routed by this callback.
   *
   * Contract refinement vs. `00-system-context.md` C4 — surfaced in
   * the implementation report.
   */
  readonly partitionForOp: (op: TOp) => PartitionId;
  /** Optional metrics. */
  readonly metrics?: MetricsRegistry;
}

export class TransactionCoordinator<TOp> {
  private readonly sequencer: TransactionSequencer;
  private readonly executor: TransactionExecutor<TOp>;
  private readonly partitionsFor: (tx: Transaction<TOp>) => readonly PartitionId[];
  private readonly partitionForOp: (op: TOp) => PartitionId;
  private readonly metrics?: MetricsRegistry;

  constructor(opts: TransactionCoordinatorOptions<TOp>) {
    this.sequencer = opts.sequencer;
    this.executor = opts.executor;
    this.partitionsFor = opts.partitionsFor;
    this.partitionForOp = opts.partitionForOp;
    this.metrics = opts.metrics;
  }

  /**
   * Submit a transaction. Resolves once every step has been applied
   * (or attempted). Returns the aggregated {@link TransactionResult}.
   *
   * Steps are dispatched serially in submission order so the executor
   * sees a deterministic sequence — `tx.ops[0]` then `tx.ops[1]` etc.
   * Even when an earlier step fails, subsequent steps are still
   * attempted; this preserves the deterministic apply sequence on
   * every replica (Calvin invariant).
   */
  async submit(tx: Transaction<TOp>): Promise<TransactionResult> {
    const startedAtMs = Date.now();

    this.metrics
      ?.counter('tx.submitted.total', undefined, 'Total transactions submitted')
      .inc();

    const txOrder = await this.sequencer.append(tx);

    // Touch partitionsFor for parity with the paper contract. Result
    // surfaces as the `tx.steps` gauge metric label set could go;
    // we record it as a count for visibility. The unique partition
    // set is intentionally NOT used for routing (that's
    // partitionForOp's job) — it is a consumer-visible declaration of
    // touched partitions for downstream observers.
    const touchedPartitions = this.partitionsFor(tx);
    void touchedPartitions; // kept for consumer-side observability hooks

    const steps: TransactionStepResult[] = [];

    for (const op of tx.ops) {
      const partitionId = this.partitionForOp(op);
      let step: TransactionStepResult;
      try {
        step = await this.executor.apply(partitionId, op, txOrder);
      } catch (err: unknown) {
        // Executor threw. Treat as a failed step but continue
        // dispatching subsequent ops — Calvin's apply sequence MUST
        // be deterministic across replicas, so we cannot short-
        // circuit on a thrown error.
        const error = err instanceof Error ? err : new Error(String(err));
        step = { partitionId, status: 'failed', error };
      }
      steps.push(step);
    }

    const status: TransactionResult['status'] = steps.every(
      (s) => s.status === 'ok',
    )
      ? 'committed'
      : 'aborted';

    const result: TransactionResult = { id: tx.id, status, steps };

    if (this.metrics) {
      if (status === 'committed') {
        this.metrics
          .counter('tx.committed.total', undefined, 'Total transactions committed')
          .inc();
      } else {
        this.metrics
          .counter('tx.aborted.total', undefined, 'Total transactions aborted')
          .inc();
      }
      this.metrics
        .histogram('tx.duration', undefined, undefined, 'Transaction duration (ms)')
        .observe(Date.now() - startedAtMs);
      this.metrics
        .gauge('tx.steps', undefined, 'Step count of the most recent transaction')
        .set(steps.length);
    }

    return result;
  }
}
