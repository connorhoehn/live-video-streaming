/**
 * Phase C4 — Multi-key transaction types.
 *
 * Calvin-style deterministic transactions: a sequencer assigns a
 * global order; per-partition executors apply their slice of each
 * transaction in that order. Atomicity follows from determinism, not
 * from locks or 2PC.
 *
 * No abort/rollback path exists — failed steps surface via
 * {@link TransactionStepResult.status} and the overall
 * {@link TransactionResult.status}. Consumers that need read-your-
 * writes within a tx wire that on the executor side; the coordinator
 * has no isolation primitives.
 *
 * Contracts mirror `docs/specs/library-expansion/00-system-context.md`
 * section C4. `PartitionId` mirrors A1; the type is duplicated here
 * (as a string alias) so this module compiles independently of A1's
 * concurrent worktree. The two declarations are structurally
 * identical and merge cleanly.
 */

// `PartitionId` is owned by A1 (`src/cluster/partition`).
import type { PartitionId } from '../partition';
export type { PartitionId };

/** Stable transaction identifier — caller-supplied. */
export type TransactionId = string;

/**
 * A multi-key transaction. The coordinator does NOT reorder ops; it
 * relies on the consumer-supplied `partitionForOp` callback to route
 * each op to its owning partition, and applies them in submission
 * order within each partition.
 *
 * @typeParam TOp — consumer-defined op shape. The library does not
 * inspect ops beyond passing them to `partitionForOp` and the
 * executor.
 */
export interface Transaction<TOp> {
  readonly id: TransactionId;
  /** Ops in user-supplied order. The coordinator does NOT reorder. */
  readonly ops: readonly TOp[];
}

/**
 * Per-step result. One entry per `executor.apply` call. The order
 * matches the order in which the coordinator dispatched the steps
 * (submission order, deterministic).
 */
export interface TransactionStepResult {
  readonly partitionId: PartitionId;
  readonly status: 'ok' | 'failed';
  readonly error?: Error;
}

/**
 * Aggregated result for a submitted transaction.
 *
 * `status` is `'committed'` iff every step's status is `'ok'`.
 * Otherwise `'aborted'`. There is NO rollback — partitions whose
 * steps committed have already applied their effects. Consumers that
 * need stricter atomicity wire compensating ops on top.
 */
export interface TransactionResult {
  readonly id: TransactionId;
  readonly status: 'committed' | 'aborted';
  readonly steps: readonly TransactionStepResult[];
}
