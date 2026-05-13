import { ConsistentHashRing } from './ConsistentHashRing';
import type { ZoneTopology } from '../cluster/topology/ZoneTopology';

/**
 * Result of a {@link ZoneSpreadPlacement} resolution. The `nodes` array is
 * the canonical replica list; `degraded` is set when zone-spread couldn't
 * be fully satisfied (fewer healthy zones than requested replicas) and
 * additional replicas had to be filled from already-covered zones.
 */
export interface ZoneSpreadDecision {
  nodes: string[];
  /** Zones each returned node belongs to, in the same order. */
  zones: string[];
  /** True when fewer distinct zones were available than requested replicas. */
  degraded: boolean;
}

/**
 * Replica placement that guarantees N replicas in N distinct zones (when
 * N zones are healthy).
 *
 * Algorithm:
 *  1. Hash the key onto the underlying consistent-hash ring.
 *  2. Walk the ring forward, selecting at most one node per zone in walk
 *     order. Stop once `replicationFactor` distinct zones have been
 *     covered (or the ring has been fully walked).
 *  3. If fewer than `replicationFactor` distinct zones are available,
 *     fill remaining slots with additional nodes from already-selected
 *     zones (degraded durability — flagged in the returned decision).
 *
 * Determinism: same key + same membership + same zones produces the same
 * placement. Order of returned nodes is determined by ring walk order
 * (deterministic given the underlying hash).
 *
 * Stability under churn: when a single node joins/leaves, the placement
 * for any given key changes by at most one node — same property as the
 * underlying ConsistentHashRing.
 *
 * Single-AZ degenerate case: when the topology reports only one zone,
 * this strategy degrades to ConsistentHashRing.getNodes (no spread
 * possible), with `degraded` set on the decision.
 */
export class ZoneSpreadPlacement {
  constructor(
    private readonly ring: ConsistentHashRing,
    private readonly topology: ZoneTopology,
  ) {}

  /**
   * Resolve replicas for `key` with detailed decision metadata.
   */
  resolve(key: string, replicationFactor: number): ZoneSpreadDecision {
    if (replicationFactor <= 0) {
      return { nodes: [], zones: [], degraded: false };
    }

    const allNodes = this.ring.getAllNodes();
    if (allNodes.length === 0) {
      return { nodes: [], zones: [], degraded: false };
    }

    // Walk-order traversal: ask the ring for ALL unique nodes starting at
    // `key`'s hash position. ConsistentHashRing.getNodes returns nodes in
    // ring walk order, deduplicated, so we get a deterministic preference
    // list to filter by zone.
    const walkOrder = this.ring.getNodes(key, allNodes.length);

    const coveredZones = new Set<string>();
    const overflowCandidates: { nodeId: string; zone: string }[] = [];
    const result: { nodeId: string; zone: string }[] = [];

    for (const nodeId of walkOrder) {
      const zone = this.topology.getZoneFor(nodeId) ?? this.topology.getLocalZone();
      if (coveredZones.has(zone)) {
        // Save for the degraded fallback pass — preserves walk order.
        overflowCandidates.push({ nodeId, zone });
        continue;
      }
      coveredZones.add(zone);
      result.push({ nodeId, zone });
      if (result.length >= replicationFactor) {
        return {
          nodes: result.map((r) => r.nodeId),
          zones: result.map((r) => r.zone),
          degraded: false,
        };
      }
    }

    // Second pass: degraded fallback. Fewer distinct zones than asked for —
    // fill from overflowCandidates in walk order.
    for (const candidate of overflowCandidates) {
      if (result.length >= replicationFactor) break;
      result.push(candidate);
    }

    return {
      nodes: result.map((r) => r.nodeId),
      zones: result.map((r) => r.zone),
      degraded: result.length < replicationFactor || coveredZones.size < replicationFactor,
    };
  }

  /**
   * Convenience accessor matching ConsistentHashRing.getNodes shape —
   * returns just the node-ID array.
   */
  getNodes(key: string, replicationFactor: number): string[] {
    return this.resolve(key, replicationFactor).nodes;
  }
}
