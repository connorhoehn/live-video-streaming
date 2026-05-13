/**
 * U3 — `raftFanOut` adapter.
 *
 * Sibling primitive to {@link import('../../quorum/quorumFanOut').quorumFanOut}.
 * Wraps a {@link RaftGroup} as a {@link FanOut} suitable for plugging into
 * B1's {@link import('../../coordinator').RequestCoordinator}. Lets callers
 * compose:
 *
 * ```ts
 *   const coord = new RequestCoordinator({
 *     resolvePartition,
 *     fanOut: raftFanOut({
 *       group,
 *       commandFromReq: (req) => ({ type: 'put', key: req.key, value: req.value }),
 *       resultFromResp: (resp) => resp as PutResult,
 *     }),
 *   });
 * ```
 *
 * Design notes:
 *
 *   - The closure ignores the `partition` argument from `RequestCoordinator`:
 *     a {@link RaftGroup} is already scoped to a single partition by the
 *     {@link import('./MultiRaftCoordinator').MultiRaftCoordinator}. We do
 *     defensively validate `partition.replicationPolicy.kind === 'raft'` so
 *     mis-wirings surface immediately rather than silently routing through
 *     a Raft propose path.
 *
 *   - For `consistency === 'LINEAR'`: route to `group.propose` (Raft's
 *     strong-consistency commit path).
 *
 *   - For `consistency === 'ONE'` / `'QUORUM'`: also `group.propose`. Raft
 *     commits via majority anyway; ONE/QUORUM are advisory at this layer
 *     for symmetry with `quorumFanOut`'s API.
 *
 *   - For `consistency === 'ALL'`: throws {@link UnsupportedConsistencyError}.
 *     Raft does not model "every replica acks" distinctly from majority.
 *
 *   - Honors the `signal` from {@link FanOut}: races the in-flight propose
 *     against an upstream abort. Whichever fires first wins. The propose
 *     deadline is bounded by the supplied `timeoutMs` (default 30 s),
 *     mirroring `quorumFanOut`.
 *
 * Metrics (when a {@link MetricsRegistry} is supplied):
 *   - `raft.fanout.total`           — counter, labels: `groupId`, `consistency`, `outcome`
 *   - `raft.fanout.errors`          — counter, labels: `groupId`, `consistency`, `outcome`
 *   - `raft.fanout.duration`        — histogram (ms), labels: `groupId`, `consistency`, `outcome`
 */

import type { Partition } from '../../partition';
import type { ConsistencyLevel } from '../../consistency';
import { UnsupportedConsistencyError } from '../../consistency';
import type { FanOut } from '../../coordinator';
import type { MetricsRegistry } from '../../../monitoring/metrics/MetricsRegistry';
import type { RaftGroup } from './RaftGroup';

/**
 * Options for {@link raftFanOut}. See module docstring for behaviour.
 */
export interface RaftFanOutOptions<TReq, TResp> {
  /** The Raft group to propose against. */
  group: RaftGroup<unknown, unknown>;
  /** Translate the request to a Raft command. */
  commandFromReq: (req: TReq) => unknown;
  /** Translate the apply result to a response. */
  resultFromResp: (resp: unknown) => TResp;
  /**
   * Per-call propose deadline in ms. Defaults to 30 s — same as
   * {@link import('../../coordinator').RequestCoordinator}'s default.
   * The caller's own `signal` is also honoured so cancellation
   * propagates promptly (whichever fires first wins).
   */
  timeoutMs?: number;
  /** Optional metrics registry; metrics are emitted under `raft.fanout.*`. */
  metrics?: MetricsRegistry;
}

const DEFAULT_TIMEOUT_MS = 30_000;

type FanOutOutcome = 'success' | 'error' | 'unsupported_consistency' | 'aborted';

export function raftFanOut<TReq, TResp>(
  opts: RaftFanOutOptions<TReq, TResp>,
): FanOut<TReq, TResp> {
  const {
    group,
    commandFromReq,
    resultFromResp,
    metrics,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = opts;

  return async (
    partition: Partition<unknown>,
    consistency: ConsistencyLevel,
    req: TReq,
    signal: AbortSignal,
  ): Promise<TResp> => {
    const startedAt = Date.now();
    const groupId = group.groupId;

    // Defensive: refuse to drive a non-raft partition through this adapter.
    // Symmetric to `quorumFanOut`'s implicit assumption that the partition
    // it's handed is `kind === 'quorum'`.
    if (partition.replicationPolicy.kind !== 'raft') {
      const err = new UnsupportedConsistencyError(consistency, 'raft');
      recordOutcome(metrics, groupId, consistency, 'unsupported_consistency', startedAt);
      throw err;
    }

    // Raft commits via majority; ALL is not modelled distinctly. The
    // coordinator's policy-level validator already rejects this, but we
    // re-check defensively so callers using `raftFanOut` standalone still
    // see the error.
    if (consistency === 'ALL') {
      const err = new UnsupportedConsistencyError(consistency, 'raft');
      recordOutcome(metrics, groupId, consistency, 'unsupported_consistency', startedAt);
      throw err;
    }

    if (signal.aborted) {
      recordOutcome(metrics, groupId, consistency, 'aborted', startedAt);
      throw new DOMException('aborted', 'AbortError');
    }

    const command = commandFromReq(req);

    try {
      const resp = await new Promise<{ index: number; result: unknown }>((resolve, reject) => {
        const onAbort = (): void => {
          cleanup();
          reject(new DOMException('aborted', 'AbortError'));
        };
        const cleanup = (): void => {
          signal.removeEventListener('abort', onAbort);
        };
        signal.addEventListener('abort', onAbort, { once: true });

        group.propose(command, timeoutMs).then(
          (value) => {
            cleanup();
            resolve(value);
          },
          (err) => {
            cleanup();
            reject(err);
          },
        );
      });

      const translated = resultFromResp(resp.result);
      recordOutcome(metrics, groupId, consistency, 'success', startedAt);
      return translated;
    } catch (err: unknown) {
      const outcome: FanOutOutcome =
        err instanceof DOMException && err.name === 'AbortError' ? 'aborted' : 'error';
      recordOutcome(metrics, groupId, consistency, outcome, startedAt);
      throw err;
    }
  };
}

/**
 * Emit the three `raft.fanout.*` metrics for a single fan-out call. No-op
 * when no {@link MetricsRegistry} was supplied.
 */
function recordOutcome(
  metrics: MetricsRegistry | undefined,
  groupId: string,
  consistency: ConsistencyLevel,
  outcome: FanOutOutcome,
  startedAt: number,
): void {
  if (!metrics) return;
  const labels = { groupId, consistency, outcome };
  metrics
    .counter('raft.fanout.total', labels, 'Total raftFanOut calls')
    .inc();
  if (outcome !== 'success') {
    metrics
      .counter('raft.fanout.errors', labels, 'raftFanOut errors by outcome')
      .inc();
  }
  metrics
    .histogram(
      'raft.fanout.duration',
      labels,
      undefined,
      'raftFanOut call duration (ms)',
    )
    .observe(Date.now() - startedAt);
}
