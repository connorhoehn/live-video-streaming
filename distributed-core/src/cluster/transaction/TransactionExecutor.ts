/**
 * Phase C4 — Per-partition transaction executor interface.
 *
 * The executor is consumer-supplied. The library does not impose a
 * shape — for in-memory tests it can be a function over a
 * `Map<K, V>` per partition; for Raft-backed deployments it can wrap
 * a {@link import('../raft/multi/RaftGroup').RaftGroup} and propose
 * `'tx-step'` commands carrying the global txOrder.
 *
 * Determinism is the entire correctness story: every replica of a
 * partition MUST produce the same outcome for the same `(partitionId,
 * op, txOrder)` triple. The library does not attempt to enforce this
 * — consumer responsibility.
 */

import type { PartitionId, TransactionStepResult } from './types';

/**
 * Per-partition executor. The coordinator calls `apply` once per op,
 * routed to the partition returned by `partitionForOp(op)`, in tx
 * submission order. Executor implementations MUST be deterministic.
 *
 * @typeParam TOp — consumer-defined op shape; opaque to the
 * coordinator beyond routing.
 */
export interface TransactionExecutor<TOp> {
  /**
   * Apply a single op on a single partition. The `txOrder` is the
   * sequencer-assigned global order index for the transaction this
   * op belongs to; it MUST be threaded through into the partition's
   * apply path so every replica observes the same effective order.
   */
  apply(
    partitionId: PartitionId,
    op: TOp,
    txOrder: number,
  ): Promise<TransactionStepResult>;
}
