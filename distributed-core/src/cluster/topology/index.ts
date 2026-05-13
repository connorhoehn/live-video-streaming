/**
 * Topology module — zone-awareness primitives and ownership rebalancing.
 *
 * - `ZoneTopology` is the canonical zone query surface for multi-AZ
 *   deployments (added in P1 of the multi-AZ rollout).
 * - `ResourceTopologyManager` and `RebalanceManager` are pre-existing
 *   advisory layers; multi-AZ work does not modify them in P1.
 */

export { ZoneTopology } from './ZoneTopology';
export type { ZoneState, ZoneTopologyEvents } from './ZoneTopology';

export { RebalanceManager } from './RebalanceManager';
export type {
  RebalanceManagerConfig,
  RebalanceReason,
  OwnershipChangePayload,
} from './RebalanceManager';

// ResourceTopologyManager exports are surfaced via `* from` re-exports
// at the package root for backwards compatibility; do not add named
// re-exports here that would shadow them.
