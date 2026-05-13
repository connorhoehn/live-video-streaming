import type { ZoneTopology } from '../topology/ZoneTopology';

/**
 * Quorum mode.
 *
 * - `majority-nodes`: the classic Raft-style majority — `floor(N/2)+1` of
 *   the configured cluster nodes must ack. Existing default behavior.
 * - `majority-zones`: requires acks from a majority of *configured zones*,
 *   with at least one ack per counted zone. Used for safety-critical
 *   coordination (locks, exclusive ownership) where AZ-level partitions
 *   must not produce divergent state.
 */
export type QuorumMode = 'majority-nodes' | 'majority-zones';

/**
 * Result of a quorum evaluation. The `satisfied` flag is the hot answer;
 * the rest is metadata for logging, debugging, and metrics.
 */
export interface QuorumDecision {
  satisfied: boolean;
  /** Human-readable reason. Useful for logging/debugging. */
  reason: string;
  /** Mode that produced this decision. */
  mode: QuorumMode;
  /**
   * Count of acks (or distinct-zone acks, depending on mode). Compared
   * against `threshold` to decide.
   */
  ackCount: number;
  /** Threshold required for satisfaction. */
  threshold: number;
  /**
   * Zones present in the ack set. For `majority-zones`, this is the
   * primary input to the decision. For `majority-nodes`, it's metadata.
   */
  ackedZones: string[];
  /**
   * Configured zones not represented in the ack set. Useful for
   * understanding *why* a decision failed.
   */
  missingZones: string[];
}

/**
 * Encapsulates a quorum decision: given a set of acking nodes (votes,
 * grants, replication acks), is the configured policy satisfied?
 *
 * Designed as a small, composable primitive so the same logic can be
 * shared between {@link QuorumDistributedLock}, application-layer
 * coordination, and any future zone-quorum-aware path.
 *
 * NOT a replacement for Raft's quorum math — Raft's safety properties
 * depend on the configured-cluster majority via
 * `RaftStateMachine.clusterConfig.members`. This class is for opt-in
 * cross-cutting policy decisions outside the consensus log.
 */
export class ZoneQuorumPolicy {
  constructor(
    private readonly topology: ZoneTopology,
    private readonly mode: QuorumMode,
  ) {}

  /**
   * Evaluate whether `ackingNodes` satisfies the quorum policy.
   *
   * @param ackingNodes - node IDs that have acknowledged
   * @param totalNodes  - configured cluster size (used by majority-nodes)
   * @param selfIncluded - true iff `ackingNodes` already includes the local node;
   *                       when false, the local node and its zone are added to
   *                       the evaluation set.
   */
  evaluate(
    ackingNodes: ReadonlySet<string> | readonly string[],
    totalNodes: number,
    selfIncluded: boolean,
  ): QuorumDecision {
    const ackSet =
      ackingNodes instanceof Set
        ? new Set(ackingNodes)
        : new Set(ackingNodes as readonly string[]);

    if (this.mode === 'majority-nodes') {
      return this.evaluateMajorityNodes(ackSet, totalNodes, selfIncluded);
    }
    return this.evaluateMajorityZones(ackSet, selfIncluded);
  }

  private evaluateMajorityNodes(
    ackSet: Set<string>,
    totalNodes: number,
    selfIncluded: boolean,
  ): QuorumDecision {
    // selfIncluded=true means the local node IS in ackSet; don't double-count.
    // selfIncluded=false means the local hasn't been added; add 1 for self.
    const ackCount = selfIncluded ? ackSet.size : ackSet.size + 1;
    const threshold = Math.floor(totalNodes / 2) + 1;
    const satisfied = ackCount >= threshold;
    const ackedZones = this.zonesFor(ackSet);
    const missingZones = this.topology
      .getAllZones()
      .filter((z) => !ackedZones.includes(z));

    return {
      satisfied,
      reason: satisfied
        ? `majority-nodes: ${ackCount}/${threshold} acks`
        : `majority-nodes: only ${ackCount}/${threshold} acks (need ${threshold - ackCount} more)`,
      mode: 'majority-nodes',
      ackCount,
      threshold,
      ackedZones,
      missingZones,
    };
  }

  private evaluateMajorityZones(
    ackSet: Set<string>,
    _selfIncluded: boolean,
  ): QuorumDecision {
    // Zone tally always includes localZone (self always votes for self);
    // selfIncluded only matters in node-count math.
    const ackedZones = this.zonesFor(ackSet);
    const threshold = this.topology.getMinZonesForQuorum();
    const ackCount = ackedZones.length;
    const satisfied = ackCount >= threshold;
    const allZones = this.topology.getAllZones();
    const missingZones = allZones.filter((z) => !ackedZones.includes(z));

    return {
      satisfied,
      reason: satisfied
        ? `majority-zones: ${ackCount}/${threshold} zones acked (${ackedZones.join(',')})`
        : `majority-zones: only ${ackCount}/${threshold} zones acked${
            missingZones.length > 0 ? ` (missing: ${missingZones.join(',')})` : ''
          }`,
      mode: 'majority-zones',
      ackCount,
      threshold,
      ackedZones,
      missingZones,
    };
  }

  /**
   * Resolve the unique zones represented by the ack set.
   *
   * The local node always counts (we always vote for ourselves):
   * `topology.getLocalZone()` is unconditionally added to the tally.
   * Adding it twice (once via the local nodeId in `ackSet`, once via
   * the topology lookup) is harmless because zones are deduplicated
   * via `Set`.
   */
  private zonesFor(ackSet: Set<string>): string[] {
    const zones = new Set<string>([this.topology.getLocalZone()]);
    for (const nodeId of ackSet) {
      const z = this.topology.getZoneFor(nodeId);
      if (z !== null) zones.add(z);
    }
    return Array.from(zones);
  }
}
