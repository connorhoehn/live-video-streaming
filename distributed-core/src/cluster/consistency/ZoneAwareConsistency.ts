/**
 * Zone-aware consistency thresholds (library-expansion-2 — U8).
 *
 * Computes the required ack count and the target replica set for
 * `LOCAL_QUORUM` and `EACH_QUORUM`. Composes with B2 `QuorumProtocol`:
 * the protocol's `requiredAcks` widens to delegate here when the level
 * is zone-aware, and uses the returned `targets` as the dispatch set
 * (a subset of partition replicas for `LOCAL_QUORUM`, the full set for
 * `EACH_QUORUM`).
 *
 * The contract in this file is LAW per
 * `docs/specs/library-expansion-2/00-system-context.md` section U8. Do
 * not change the signatures without surfacing the disagreement back to
 * the rollout owner.
 */

import type { NodeId, Partition } from '../partition';
import type { ZoneTopology } from '../topology/ZoneTopology';
import type { ConsistencyLevel } from './types';

/**
 * Input for {@link computeZoneAwareThreshold}. The `level` MUST be a
 * zone-aware level (`'LOCAL_QUORUM'` or `'EACH_QUORUM'`); other levels
 * throw.
 */
export interface ZoneAwareThresholdInput {
  /** Partition whose replicas (`[owner, ...replicas]`) form the universe. */
  readonly partition: Partition<unknown>;
  /** Zone topology used to resolve each replica's zone. */
  readonly zoneTopology: ZoneTopology;
  /** Caller's local zone — required for `'LOCAL_QUORUM'`. */
  readonly localZone: string;
  /** Consistency level. MUST be zone-aware. */
  readonly level: ConsistencyLevel;
}

/**
 * Result of {@link computeZoneAwareThreshold}.
 */
export interface ZoneAwareThreshold {
  /**
   * Replicas the protocol should fan out to.
   *
   *   - `LOCAL_QUORUM`: partition replicas in `localZone` only.
   *   - `EACH_QUORUM` : all partition replicas (every zone).
   */
  readonly targets: readonly NodeId[];

  /**
   * Total acks required across {@link targets}.
   *
   *   - `LOCAL_QUORUM`: `floor(localReplicas / 2) + 1`.
   *   - `EACH_QUORUM` : sum of per-zone `floor(zoneReplicas / 2) + 1`,
   *                     across only those zones that contain replicas.
   */
  readonly requiredAcks: number;

  /**
   * For `EACH_QUORUM`, the per-zone breakdown of required acks (zone →
   * count). Undefined for `LOCAL_QUORUM` (a single-zone fan-out).
   *
   * Zones with zero partition replicas are NOT included in the map —
   * they require zero acks and the protocol has nothing to fan out to
   * in those zones.
   */
  readonly perZoneAcks?: ReadonlyMap<string, number>;
}

/**
 * Compute the target replica set + ack threshold for a zone-aware
 * consistency level.
 *
 * Semantics:
 *
 *   - `LOCAL_QUORUM`:
 *     - `targets` = partition replicas whose zone equals `localZone`.
 *     - `requiredAcks` = `floor(localReplicas / 2) + 1`.
 *     - `perZoneAcks` = undefined.
 *
 *   - `EACH_QUORUM`:
 *     - `targets` = all partition replicas (across every zone).
 *     - `requiredAcks` = sum over zones with ≥1 replica of
 *       `floor(zoneReplicas / 2) + 1`.
 *     - `perZoneAcks` = map of zone → required acks (only zones with
 *       at least one replica).
 *
 * Edge cases:
 *
 *   - A zone with zero partition replicas (replicas don't span all
 *     configured zones) requires zero acks for `EACH_QUORUM` and is
 *     omitted from `perZoneAcks`.
 *   - If the partition has zero replicas in `localZone` for
 *     `LOCAL_QUORUM`, the result is `targets=[]` and `requiredAcks=0`
 *     (the protocol layer rejects this as unreachable; this helper
 *     just returns the math).
 *
 * Throws if `level` is not a zone-aware level.
 */
export function computeZoneAwareThreshold(
  input: ZoneAwareThresholdInput,
): ZoneAwareThreshold {
  const { partition, zoneTopology, localZone, level } = input;

  if (level !== 'LOCAL_QUORUM' && level !== 'EACH_QUORUM') {
    throw new Error(
      `computeZoneAwareThreshold: level ${level} is not zone-aware`,
    );
  }

  const replicas: readonly NodeId[] = [
    partition.owner,
    ...partition.replicas,
  ];

  // Bucket replicas by zone. Replicas whose zone cannot be resolved are
  // dropped silently — the protocol layer will surface the resulting
  // ack-shortfall as `QuorumNotReachedError`.
  const byZone = new Map<string, NodeId[]>();
  for (const replica of replicas) {
    const zone = zoneTopology.getZoneFor(replica);
    if (zone === null) continue;
    let bucket = byZone.get(zone);
    if (!bucket) {
      bucket = [];
      byZone.set(zone, bucket);
    }
    bucket.push(replica);
  }

  if (level === 'LOCAL_QUORUM') {
    const local = byZone.get(localZone) ?? [];
    const requiredAcks =
      local.length === 0 ? 0 : Math.floor(local.length / 2) + 1;
    return {
      targets: local,
      requiredAcks,
    };
  }

  // EACH_QUORUM: full fan-out, sum of per-zone majorities. Preserve
  // partition replica order in `targets` for determinism.
  const targets: NodeId[] = [];
  const perZone = new Map<string, number>();
  for (const replica of replicas) {
    const zone = zoneTopology.getZoneFor(replica);
    if (zone === null) continue;
    targets.push(replica);
  }
  let requiredAcks = 0;
  for (const [zone, bucket] of byZone) {
    if (bucket.length === 0) continue;
    const need = Math.floor(bucket.length / 2) + 1;
    perZone.set(zone, need);
    requiredAcks += need;
  }

  return {
    targets,
    requiredAcks,
    perZoneAcks: perZone,
  };
}
