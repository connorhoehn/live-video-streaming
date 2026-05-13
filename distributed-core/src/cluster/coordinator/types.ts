/**
 * B1 — RequestCoordinator types.
 *
 * Lifted from `docs/specs/library-expansion/00-system-context.md` section B1.
 * Coordinator-specific error types live here; the A4 errors
 * (`UnsupportedConsistencyError`) are re-exported from the barrel for
 * convenience.
 */

import type { Partition } from '../partition';
import type { ConsistencyLevel } from '../consistency';
import { CoreError } from '../../common/errors';

/**
 * Per-call options for {@link RequestCoordinator.coordinate}.
 */
export interface CoordinateOptions {
  /** Requested consistency level for this call. */
  consistency: ConsistencyLevel;
  /** Per-call timeout in ms. If elapsed, the coordinator aborts the
   *  in-flight fan-out and throws `CoordinatorTimeoutError`. */
  timeoutMs?: number;
}

/**
 * Caller-supplied fan-out. Receives the partition the coordinator picked,
 * the consistency level, the request payload, and an `AbortSignal` that
 * fires if the coordinator's timeout elapses.
 *
 * The fan-out is the seam where protocol-specific logic lives (Raft
 * propose, quorum read/write, custom user protocols). The coordinator
 * itself is protocol-agnostic.
 */
export type FanOut<TReq, TResp> = (
  partition: Partition<unknown>,
  consistency: ConsistencyLevel,
  req: TReq,
  signal: AbortSignal,
) => Promise<TResp>;

/**
 * Thrown when the coordinator's timeoutMs elapses before the fan-out
 * resolves. Wraps the abort cause when available.
 */
export class CoordinatorTimeoutError extends CoreError {
  constructor(public readonly timeoutMs: number, public readonly cause?: unknown) {
    super('coordinator-timeout', `coordinator timed out after ${timeoutMs}ms`);
  }
}

/**
 * Thrown when {@link RequestCoordinator}'s `resolvePartition` returns a
 * nullish partition. The brief asks for a discrete error type so callers
 * can distinguish "no partition for this key" from genuine fan-out
 * errors.
 */
export class PartitionNotFoundError extends CoreError {
  constructor(public readonly detail?: string) {
    super('partition-not-found', detail ? `partition not found: ${detail}` : 'partition not found');
  }
}

/**
 * Outcome label values used on coordinator metrics. Exported so consumers
 * (and tests) can avoid string typos.
 */
export type CoordinatorOutcome =
  | 'success'
  | 'timeout'
  | 'error'
  | 'unsupported_consistency';

/** Re-exported for convenience at the call-site of the coordinator. */
export type { Partition, PartitionId } from '../partition';
