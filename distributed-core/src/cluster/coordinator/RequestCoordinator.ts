/**
 * B1 — RequestCoordinator.
 *
 * Generic coordinator pattern: receive a request -> resolve the
 * partition -> validate consistency level against the partition's
 * replication policy -> fan out to replicas via the caller-supplied
 * `FanOut` -> emit metrics -> return the aggregated response.
 *
 * The coordinator does NOT implement any specific protocol. Raft,
 * Quorum (B2), and any future user protocol plug into the coordinator
 * via the `FanOut` callback.
 *
 * Stateless except for metric accumulators kept on the supplied
 * `MetricsRegistry`.
 */

import type { Partition, ReplicationPolicy } from '../partition';
import type { ConsistencyLevel } from '../consistency';
import { UnsupportedConsistencyError } from '../consistency';
import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import {
  CoordinateOptions,
  CoordinatorTimeoutError,
  CoordinatorOutcome,
  FanOut,
  PartitionNotFoundError,
} from './types';

/**
 * Constructor options for {@link RequestCoordinator}.
 *
 * @typeParam TReq  - Request payload type carried through to the fan-out.
 * @typeParam TResp - Response type produced by the fan-out.
 */
export interface RequestCoordinatorOptions<TReq, TResp> {
  /**
   * Partition lookup. The coordinator does NOT know how to extract keys
   * from requests — the caller provides this resolver.
   *
   * Returning a nullish value causes
   * {@link RequestCoordinator.coordinate} to throw a
   * {@link PartitionNotFoundError}.
   */
  resolvePartition(req: TReq): Partition<unknown> | null | undefined;

  /** Fan-out function: given a partition and replicas, dispatch + aggregate. */
  fanOut: FanOut<TReq, TResp>;

  /** Optional metrics registry. Coordinator metrics are emitted under
   *  the `coordinator.*` namespace; labels: `consistency`, `partitionId`,
   *  `outcome`. */
  metrics?: MetricsRegistry;
}

/**
 * Coordinator-side defense for consistency-level / replication-policy
 * mismatches. The actual protocol implementation enforces this too,
 * but failing fast at the coordinator surfaces caller errors closer to
 * the caller. Mirrors the reference table from the B1 brief.
 */
function validateConsistency(
  policy: ReplicationPolicy,
  level: ConsistencyLevel,
): void {
  if (policy.kind === 'raft') {
    // Raft supports ONE / QUORUM / LINEAR (LINEAR via read-index).
    if (level === 'ALL') throw new UnsupportedConsistencyError(level, 'raft');
  } else if (policy.kind === 'quorum') {
    // Quorum supports ONE / QUORUM / ALL but never LINEAR.
    if (level === 'LINEAR') throw new UnsupportedConsistencyError(level, 'quorum');
  } else if (policy.kind === 'single') {
    // Single-replica partitions: any level resolves to the single replica.
  }
}

/**
 * Generic request coordinator. See module docstring for semantics.
 */
export class RequestCoordinator<TReq, TResp> {
  private readonly resolvePartitionFn: (req: TReq) => Partition<unknown> | null | undefined;
  private readonly fanOutFn: FanOut<TReq, TResp>;
  private readonly metrics?: MetricsRegistry;

  constructor(opts: RequestCoordinatorOptions<TReq, TResp>) {
    this.resolvePartitionFn = opts.resolvePartition;
    this.fanOutFn = opts.fanOut;
    this.metrics = opts.metrics;
  }

  /**
   * Coordinate a single request. Resolves the partition, validates
   * consistency against the partition's replication policy, wires an
   * AbortController for the timeout, invokes the fan-out, emits
   * metrics, and returns the response.
   */
  async coordinate(req: TReq, opts: CoordinateOptions): Promise<TResp> {
    const startedAt = Date.now();
    const consistency = opts.consistency;

    // 1. Resolve partition.
    const partition = this.resolvePartitionFn(req);
    if (partition == null) {
      this.recordOutcome('unknown', consistency, 'error', startedAt);
      throw new PartitionNotFoundError();
    }
    const partitionId = partition.id;

    // 2. Validate consistency vs replication policy.
    try {
      validateConsistency(partition.replicationPolicy, consistency);
    } catch (err: unknown) {
      this.recordOutcome(partitionId, consistency, 'unsupported_consistency', startedAt);
      throw err;
    }

    // 3. Wire AbortController + timeout.
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    if (timeoutMs != null && timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true;
        // The cause carried through the abort surfaces inside
        // CoordinatorTimeoutError below.
        controller.abort(new CoordinatorTimeoutError(timeoutMs));
      }, timeoutMs);
      // Don't keep the event loop alive on the timer alone.
      if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
    }

    try {
      // 4. Invoke fan-out with the abort signal.
      const resp = await this.fanOutFn(partition, consistency, req, controller.signal);
      this.recordOutcome(partitionId, consistency, 'success', startedAt);
      return resp;
    } catch (err: unknown) {
      if (timedOut) {
        const timeoutErr = new CoordinatorTimeoutError(timeoutMs as number, err);
        this.recordOutcome(partitionId, consistency, 'timeout', startedAt);
        throw timeoutErr;
      }
      this.recordOutcome(partitionId, consistency, 'error', startedAt);
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Emit the three coordinator metrics for a single coordinate() call.
   * No-op when no MetricsRegistry was supplied.
   */
  private recordOutcome(
    partitionId: string,
    consistency: ConsistencyLevel,
    outcome: CoordinatorOutcome,
    startedAt: number,
  ): void {
    if (!this.metrics) return;
    const labels = { consistency, partitionId, outcome };
    this.metrics
      .counter('coordinator.requests.total', labels, 'Total coordinator requests')
      .inc();
    if (outcome !== 'success') {
      this.metrics
        .counter('coordinator.requests.errors', labels, 'Coordinator request errors by outcome')
        .inc();
    }
    this.metrics
      .histogram(
        'coordinator.request.duration',
        labels,
        undefined,
        'Coordinator request duration (ms)',
      )
      .observe(Date.now() - startedAt);
  }
}
