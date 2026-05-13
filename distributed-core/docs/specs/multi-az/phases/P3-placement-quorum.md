# Phase 3 — Placement and Zone Quorum

## Goal

Two related correctness primitives:

1. **`ZoneSpreadPlacement`** — a placement strategy that returns N replicas from N distinct zones before duplicating intra-zone. Provides AZ-failure durability for Class A workloads (rooms, ranges, queues).

2. **`ZoneQuorumPolicy` + `QuorumDistributedLock` opt-in** — a quorum decision mode that requires votes from a *majority of zones* (not just a majority of nodes). Closes the split-brain window for locks across asymmetric AZ layouts (e.g., 3+1+1).

## Why this phase

Without P3:
- A 3-replica resource can land all replicas in the same AZ, and a single AZ failure loses everything (today's `ConsistentHashRing.getNodes` doesn't check zones)
- A 5-node lock cluster as 3+1+1 with `majority-nodes` quorum can grant locks unilaterally from AZ-A (which has self-majority within its 3 nodes), creating a hidden split-brain window during cross-AZ partitions

With P3:
- `ZoneSpreadPlacement` deterministically spreads replicas across zones — losing one AZ never loses all replicas
- `majority-zones` quorum requires multi-zone witness, eliminating the AZ-A-only split-brain

## Required reading

1. `docs/specs/multi-az/00-system-context.md`
2. `docs/specs/multi-az/02-design.md` (especially §4.5, §4.8)
3. `docs/specs/multi-az/phases/P1-topology-foundation.md`
4. `src/routing/ConsistentHashRing.ts`
5. `src/routing/ClusterRouting.ts`
6. `src/routing/RebalancePolicy.ts` (for `PlacementStrategy` interface)
7. `src/cluster/locks/QuorumDistributedLock.ts`
8. `src/cluster/locks/DistributedLock.ts`

## Files to add or modify

### New files

- `src/routing/ZoneSpreadPlacement.ts` — new placement strategy
- `src/cluster/quorum/ZoneQuorumPolicy.ts` — new quorum decision policy
- `test/unit/routing/ZoneSpreadPlacement.unit.test.ts`
- `test/unit/cluster/quorum/ZoneQuorumPolicy.unit.test.ts`
- `test/integration/cluster/locks/zone-quorum-lock.integration.test.ts`
- `test/integration/cluster/raft/zone-spread-placement.integration.test.ts`

### Modified files

- `src/routing/index.ts` — export `ZoneSpreadPlacement`
- `src/cluster/locks/QuorumDistributedLock.ts` — add `quorumPolicy` config
- `src/cluster/raft/RaftEntityRegistry.ts` — add `transferToZone(entityId, zone)` convenience API
- `src/index.ts` — re-export `ZoneSpreadPlacement` and `ZoneQuorumPolicy`

## API additions

### ZoneSpreadPlacement

```ts
// src/routing/ZoneSpreadPlacement.ts
import type { ZoneTopology } from '../cluster/topology/ZoneTopology';
import type { ConsistentHashRing } from './ConsistentHashRing';
import type { PlacementStrategy } from './RebalancePolicy';

/**
 * Replica placement that guarantees N replicas in N distinct zones.
 *
 * Algorithm:
 * 1. Hash the key onto the ring.
 * 2. Walk the ring forward, selecting at most one node per zone, in walk
 *    order. Stop when N distinct zones have been covered (or the ring
 *    has been fully walked).
 * 3. If fewer than N zones are healthy, fill the remaining slots with
 *    additional nodes from the already-selected zones (durability is
 *    degraded; document this in the result for callers that care).
 *
 * Determinism: same key + same membership + same zones produces the same
 * placement. Order of returned nodes is determined by ring walk order
 * (which is deterministic given the hash function).
 *
 * Stable under churn: when a single node joins/leaves, the placement for
 * any given key changes by at most one node — same property as the
 * underlying ConsistentHashRing.
 */
export class ZoneSpreadPlacement implements PlacementStrategy {
  constructor(
    private readonly ring: ConsistentHashRing,
    private readonly topology: ZoneTopology,
  ) {}

  getOwners(key: string, replicationFactor: number): string[] {
    // ... see algorithm above
  }
}
```

### ZoneQuorumPolicy

```ts
// src/cluster/quorum/ZoneQuorumPolicy.ts
import type { ZoneTopology } from '../topology/ZoneTopology';

export type QuorumMode = 'majority-nodes' | 'majority-zones';

export interface QuorumDecision {
  satisfied: boolean;
  /** Human-readable reason. Useful for logging/debugging. */
  reason: string;
  /** Zones that contributed to the decision. */
  ackedZones: string[];
  /** Zones that were configured but did not contribute. */
  missingZones: string[];
  /** Number of acks counted. */
  ackCount: number;
  /** Threshold for satisfaction. */
  threshold: number;
}

/**
 * Encapsulates a quorum decision: given a set of "acking" nodes (votes,
 * grants, replication acks, whatever), is the policy satisfied?
 *
 * Two modes:
 *   - majority-nodes: classic floor(N/2)+1, mode-equivalent to current
 *     QuorumDistributedLock and Raft. Used for low-coordination workloads
 *     where AZ failure mode is "live with it."
 *   - majority-zones: requires acks from a majority of *configured* zones,
 *     with at least one ack per zone counted. Used when AZ-failure must
 *     not produce divergence (locks, exclusive ownership).
 */
export class ZoneQuorumPolicy {
  constructor(
    private readonly topology: ZoneTopology,
    private readonly mode: QuorumMode,
  ) {}

  /**
   * Evaluate whether `ackingNodes` satisfies the quorum policy.
   *
   * @param ackingNodes — set of node IDs that have acknowledged
   * @param totalNodes — the configured cluster size (for majority-nodes mode)
   * @param selfIncluded — true if `ackingNodes` already includes self
   */
  evaluate(
    ackingNodes: ReadonlySet<string> | string[],
    totalNodes: number,
    selfIncluded: boolean,
  ): QuorumDecision {
    // ... see modes
  }
}
```

Modes in detail:

```
majority-nodes:
  threshold = floor(totalNodes / 2) + 1
  ackCount = ackingNodes.size + (selfIncluded ? 0 : 1)
  satisfied = ackCount >= threshold

majority-zones:
  zones-with-acks = unique zones from ackingNodes (using topology.getZoneFor)
  if !selfIncluded: include topology.getLocalZone() in zones-with-acks
  threshold = topology.getMinZonesForQuorum()
  ackCount = zones-with-acks.size
  satisfied = ackCount >= threshold
```

### QuorumDistributedLock opt-in

```ts
// src/cluster/locks/QuorumDistributedLock.ts (modifications)
export interface QuorumDistributedLockOptions {
  // ... existing fields
  /**
   * Quorum policy. 'majority-nodes' is the existing behavior.
   * 'majority-zones' requires acks from a majority of configured zones —
   * recommended for multi-AZ deployments where split-brain across AZs
   * must not produce divergent state.
   *
   * Defaults to 'majority-nodes' for backwards compatibility.
   */
  quorumPolicy?: QuorumMode;

  /**
   * Required when quorumPolicy === 'majority-zones'.
   */
  zoneTopology?: ZoneTopology;
}
```

In `tryAcquire`, after collecting grants, evaluate via `ZoneQuorumPolicy.evaluate(grants, totalAlive, selfIncluded=true)` and gate the local grant on `decision.satisfied`. Existing log lines should include the `decision.reason` for debugging.

### RaftEntityRegistry.transferToZone

```ts
// src/cluster/raft/RaftEntityRegistry.ts (modifications)
async transferToZone(
  entityId: string,
  targetZone: string,
  options?: { preferLeastLoaded?: boolean },
): Promise<EntityRecord> {
  // 1. Resolve a healthy node in targetZone via ZoneTopology
  // 2. If no healthy node, throw NoHealthyNodeInZoneError
  // 3. Delegate to existing transferEntity(entityId, chosenNodeId)
}
```

This requires `RaftEntityRegistry` to receive a `ZoneTopology` reference (constructor injection or setter). Backwards-compat: if no topology is set, `transferToZone` throws a clear error.

## Behavior changes

**Single-AZ deployments**: no change. New APIs are opt-in.

**Multi-AZ deployments using new APIs**:
- `ZoneSpreadPlacement` returns different replica sets than `ConsistentHashRing.getNodes` for the same key
- `QuorumDistributedLock` with `majority-zones` rejects acquisitions that would have succeeded under `majority-nodes`

These are the *intended* behavior changes — they're correctness improvements for callers that opt in.

## Test plan

### Unit tests

`ZoneSpreadPlacement.unit.test.ts`:

1. **3 zones, 3 replicas**: 9 nodes (3+3+3), key="foo", replicationFactor=3 → 3 nodes from 3 distinct zones
2. **3 zones, 2 replicas**: same setup, replicationFactor=2 → 2 nodes from 2 distinct zones (the 2 zones nearest the key on the ring)
3. **3 zones, 5 replicas (over-replication)**: replicationFactor=5 → 3 distinct zones first, then 2 additional nodes from the already-covered zones (fall back to ring order within zone)
4. **2 zones available, 3 replicas requested**: 6 nodes (3+3+0) — only 2 zones healthy → 2 nodes from 2 zones, 1 fallback from already-covered zone. Decision is logged with degradation flag.
5. **Determinism**: same input produces same output across 1000 calls
6. **Churn stability**: add a single node to a 9-node cluster, observe that placement for any of 1000 random keys changes by at most one node

`ZoneQuorumPolicy.unit.test.ts`:

1. **majority-nodes**: 5 nodes total. 3 acks (with self) → satisfied. 2 acks → not satisfied.
2. **majority-zones, 3 zones**: acks from 1 zone → not satisfied (threshold=2). Acks from 2 zones → satisfied.
3. **majority-zones, asymmetric layout**: 3+1+1 nodes. Acks from all 3 nodes in az-a (self-included) → only 1 zone, not satisfied. Acks from 1 node in az-a + 1 node in az-b → 2 zones, satisfied.
4. **Self-zone counted**: `selfIncluded=false` adds local zone to acked set.
5. **Decision metadata is correct**: `ackedZones`, `missingZones`, `ackCount`, `threshold`, `reason` all populated correctly across modes.

### Integration tests

`zone-spread-placement.integration.test.ts`:

1. **Spread observed in cluster**: 9-node 3+3+3 cluster, register 100 entities with replicationFactor=3 using `ZoneSpreadPlacement`. Verify every entity has replicas in 3 distinct zones.
2. **AZ failure tolerance**: kill all 3 nodes in az-c. For each of the 100 entities, verify at least one replica survives (in az-a or az-b).
3. **Determinism across cluster**: query the same key from multiple nodes — every node computes the same placement.

`zone-quorum-lock.integration.test.ts`:

1. **3+1+1 cluster, no partition**: acquire lock with `majority-zones`. Should succeed (3 zones reachable; threshold=2).
2. **3+1+1 cluster, partition az-a from az-b+az-c**:
   - With `majority-nodes`: acquire from az-a → succeeds (3 nodes in az-a > floor(5/2)+1=3). Acquire from az-b+c → succeeds (2 nodes >= 3? No, 2 < 3 — fails. Hmm, let me reconsider).
   
   Wait — with 3+1+1, majority-nodes is 3. AZ-A has exactly 3 → can grant. AZ-B+C has 2 → cannot grant. So actually `majority-nodes` is *correct* in this layout. The split-brain risk shows in 3+2+0 or different layouts.
   
   Re-test with **2+2+1 cluster, partition az-c from az-a+az-b**:
   - With `majority-nodes` (threshold=3): az-a+az-b has 4 nodes → succeeds. az-c has 1 → fails. ✓
   - With `majority-zones` (threshold=2): az-a+az-b has 2 zones → succeeds. az-c has 1 zone → fails. ✓
   
   Now consider **3+2+0 cluster** (degenerate but possible during deploys), partition az-a from az-b:
   - With `majority-nodes` (threshold=3): az-a has 3 → succeeds. az-b has 2 → fails. But az-a believes it has full majority and grants unilaterally — when az-b heals, az-b's locks may have been granted independently.
   - With `majority-zones` (threshold=2 of 2 zones): az-a sees 1 zone → fails. az-b sees 1 zone → fails. **Neither side grants.** No split-brain.

3. **Healthy 3-zone cluster**: verify both modes succeed equivalently (`majority-nodes` and `majority-zones` both grant under healthy 3-AZ conditions).

4. **Acquisition latency**: measure with both modes. `majority-zones` adds ~1 cross-AZ round-trip (visible in latency histograms — useful baseline for ops).

## Acceptance criteria

- [ ] All unit + integration tests pass
- [ ] Existing tests still pass (no regressions)
- [ ] `npx tsc --noEmit` clean
- [ ] `RaftEntityRegistry.transferToZone` API exposed in `src/index.ts`
- [ ] `docs/DEPLOYMENT.md` documents `quorumPolicy` and recommended use
- [ ] One example in `examples/` demonstrating `ZoneSpreadPlacement` (can be a flag in `room-ownership` example)

## Out of scope

- Don't change Raft's quorum (it stays node-count via the precursor fix). Zone quorum is for *locks and explicit policy decisions*, not for Raft consensus.
- Don't add zone-aware Raft replication batching — that's P4
- Don't add bounded-staleness reads — that's P5
- Don't update other sample apps — that's P6

## Dispatch context

```
Implement Phase 3 from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P3-placement-quorum.md.

Required reading:
- docs/specs/multi-az/00-system-context.md
- docs/specs/multi-az/02-design.md
- docs/specs/multi-az/phases/P1-topology-foundation.md
- docs/specs/multi-az/phases/P3-placement-quorum.md (your brief)

Earlier phases that have shipped: precursor, P1. (P2 may or may not have shipped — your work is independent of P2.)

ZoneTopology is available. Don't expand scope.
```
