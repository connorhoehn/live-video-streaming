/**
 * Tunable read/write consistency, expressed at the API boundary
 * (Phase A4 + library-expansion-2 U8).
 *
 * Levels:
 *   - `'ONE'`           — any one replica responds (lowest latency, weakest)
 *   - `'QUORUM'`        — majority of replicas respond
 *   - `'ALL'`           — every replica responds
 *   - `'LINEAR'`        — linearizable read/write (Raft only; rejected by
 *                         quorum protocol)
 *   - `'LOCAL_QUORUM'`  — majority of replicas within the LOCAL zone respond
 *                         (zone-aware; consult `computeZoneAwareThreshold`)
 *   - `'EACH_QUORUM'`   — majority of replicas within EACH zone respond
 *                         (zone-aware; consult `computeZoneAwareThreshold`)
 *
 * Each consistency-aware protocol declares which levels it supports via
 * {@link ConsistencyAware.supportedLevels}. Callers that pass an
 * unsupported level get a {@link UnsupportedConsistencyError}.
 *
 * The contract in this file is LAW per
 * `docs/specs/library-expansion/00-system-context.md` section A4 and
 * `docs/specs/library-expansion-2/00-system-context.md` section U8. Do
 * not change the type / interface signatures without surfacing the
 * disagreement back to the rollout owner.
 */

export type ConsistencyLevel =
  | 'ONE'
  | 'QUORUM'
  | 'ALL'
  | 'LINEAR'
  | 'LOCAL_QUORUM'
  | 'EACH_QUORUM';

/**
 * Capability advertisement for protocols that accept a
 * {@link ConsistencyLevel}.
 *
 * Protocols implement this interface so callers can introspect supported
 * levels at runtime and so generic coordinators can validate caller input
 * before dispatching.
 */
export interface ConsistencyAware {
  readonly supportedLevels: readonly ConsistencyLevel[];
}
