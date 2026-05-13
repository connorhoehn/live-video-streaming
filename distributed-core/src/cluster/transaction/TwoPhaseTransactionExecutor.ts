/**
 * Two-phase commit executor interface — consumer-implemented.
 *
 * Unlike the Calvin-style {@link TransactionExecutor} (which relies on
 * determinism for atomicity), this interface provides explicit
 * prepare/commit/rollback lifecycle hooks for pessimistic 2PC
 * transactions.
 *
 * Consumers implement this interface on top of their storage engine.
 * The coordinator calls these methods during the respective transaction
 * phases.
 */

import type { PartitionId } from './types';

/**
 * Result of the prepare phase on a single partition.
 *
 * - `'prepared'` — locks acquired, ready to commit.
 * - `'conflict'` — write-write conflict detected, abort transaction.
 * - `'condition-failed'` — a precondition check failed (e.g.,
 *   conditional write whose condition evaluated to false).
 */
export interface PrepareResult {
  readonly partitionId: PartitionId;
  readonly status: 'prepared' | 'conflict' | 'condition-failed';
  /** Opaque token identifying the held lock set. Required for commit/rollback. */
  readonly lockToken?: string;
}

/**
 * Per-partition executor for two-phase commit transactions.
 *
 * @typeParam TOp — consumer-defined op shape; opaque to the coordinator.
 */
export interface TwoPhaseTransactionExecutor<TOp> {
  /**
   * Prepare phase: acquire locks and validate ops on a single partition.
   * Returns a {@link PrepareResult} indicating whether the partition is
   * ready to commit.
   */
  prepare(partitionId: PartitionId, ops: readonly TOp[]): Promise<PrepareResult>;

  /**
   * Commit phase: finalize the prepared transaction on a single partition.
   * The `lockToken` is the token returned by {@link prepare}.
   *
   * This MUST NOT fail under normal operation — once prepare succeeds,
   * commit is expected to succeed. Failures here represent critical
   * infrastructure errors.
   */
  commit(partitionId: PartitionId, lockToken: string): Promise<void>;

  /**
   * Rollback phase: release locks and discard prepared state on a
   * single partition. Best-effort — rollback failures are swallowed
   * by the coordinator (locks will timeout as the safety net).
   */
  rollback(partitionId: PartitionId, lockToken: string): Promise<void>;
}
