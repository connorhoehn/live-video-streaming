# Phase 2 — Resilience: Zone Grace Window and Stratified Gossip

## Goal

Make the cluster behave sensibly when an entire AZ goes silent. Two changes:

1. **Failure-detector zone grace window**: when N peers in the same zone all become SUSPECT in a short window, suppress mark-DEAD for that zone for `zoneFailureGraceMs`. Prevents spurious member-left events during AZ blips.

2. **Zone-stratified gossip fanout**: each gossip round picks at least 1 cross-zone target before duplicating intra-zone. Bounds convergence time at ~1 round across AZs regardless of cluster size.

Neither change is required for correctness — Raft is protected by the precursor fix. P2 fixes the *user-visible* behavior (member events firing in storms during transient AZ silence) and the *operational behavior* (fast cluster-wide convergence).

## Why this phase

Without P2, an AZ blip causes:
- Every node in the silent AZ marked DEAD within `deadTimeout` (~6s default)
- App code subscribed to `member-left` sees a storm of events
- When the AZ recovers, every node re-joins, generating another storm of `member-joined`
- Apps that hang ownership/state on these events thrash hard

With P2, an AZ blip causes:
- Nodes in the silent AZ stay SUSPECT until `zoneFailureGraceMs` elapses
- If the AZ recovers within the grace window, nodes return to ALIVE with no member events fired
- If not, mark-DEAD storm proceeds (correct behavior for genuine AZ loss)

## Required reading

1. `docs/specs/multi-az/00-system-context.md`
2. `docs/specs/multi-az/02-design.md` (especially §4.2 and §4.3)
3. `docs/specs/multi-az/phases/P1-topology-foundation.md` (P2 depends on `ZoneTopology` shipping in P1)
4. `src/monitoring/FailureDetector.ts` — current per-peer thresholds
5. `src/gossip/GossipStrategy.ts` — current fanout selection

## Files to add or modify

### Modified files

- `src/monitoring/FailureDetector.ts` — add zone grace window logic
- `src/monitoring/types.ts` (or wherever `FailureDetectorOptions` lives) — add new options
- `src/gossip/GossipStrategy.ts` — stratified target selection
- `src/cluster/ClusterManager.ts` — pass `ZoneTopology` to FailureDetector and GossipStrategy

### New tests

- `test/unit/monitoring/FailureDetector.zoneGrace.unit.test.ts`
- `test/unit/gossip/GossipStrategy.stratified.unit.test.ts`
- `test/integration/cluster/topology/az-blip.integration.test.ts`

## API additions

### FailureDetector options

```ts
// src/monitoring/types.ts
export interface FailureDetectorOptions {
  // ... existing fields
  /**
   * If at least this many peers in the same zone transition to SUSPECT
   * within `zoneFailureWindowMs`, suppress further SUSPECT→DEAD
   * transitions for the zone for `zoneFailureGraceMs`.
   *
   * Defaults: trigger=2, window=2*heartbeatInterval, grace=3*failureTimeout.
   *
   * Multi-AZ mode only — ignored in single-AZ.
   */
  zoneFailureTrigger?: number;
  zoneFailureWindowMs?: number;
  zoneFailureGraceMs?: number;
}
```

### FailureDetector wiring

`FailureDetector` constructor accepts an optional `ZoneTopology` reference. When set:

1. On each peer transition to SUSPECT, record `(peerId, zone, ts)` in a sliding window.
2. Before transitioning a peer SUSPECT→DEAD, check: did at least `zoneFailureTrigger` peers in the same zone go SUSPECT within the last `zoneFailureWindowMs`? If so, set `zoneGraceUntil[zone] = now + zoneFailureGraceMs` and skip the DEAD transition for any peer in that zone whose `zoneGraceUntil` is in the future.
3. When the grace expires, allow normal SUSPECT→DEAD transitions to proceed.
4. If a peer in a graced zone returns to ALIVE before the grace expires, the grace remains in effect for the rest of the zone (single peer recovery doesn't cancel it).

### GossipStrategy changes

```ts
// src/gossip/GossipStrategy.ts
export interface GossipStrategyOptions {
  // ... existing fields
  /**
   * Minimum number of cross-zone gossip targets per round. Defaults to 1.
   * Multi-AZ mode only.
   */
  crossZoneFanout?: number;
}
```

`GossipStrategy.selectTargets(round)`:

```
Given the existing `fanout` count and `crossZoneFanout`:

1. Identify peers in OTHER zones (not localZone). Pick min(crossZoneFanout, available)
   cross-zone targets, deterministically rotated each round (avoid always picking
   the same cross-zone peer).
2. Identify peers in localZone. Pick (fanout - crossZoneFanoutPicked) intra-zone
   targets via the existing random selection.
3. Return the union.
```

When `topology.mode === 'single-az'`, `crossZoneFanout` is ignored and behavior reduces to the existing random fanout.

## Behavior changes

**Single-AZ deployments**: no change.

**Multi-AZ deployments**:
- Member events for whole-AZ silence are delayed by `zoneFailureGraceMs` (default ~9s)
- Gossip fanout selection is partially deterministic (cross-zone slot rotates)

## Test plan

### Unit tests

`FailureDetector.zoneGrace.unit.test.ts`:

1. **Single peer SUSPECT does not trigger grace**: 1 peer in zone goes SUSPECT, others stay ALIVE. After SUSPECT→DEAD timer expires, the peer transitions DEAD normally.

2. **N peers in same zone trigger grace**: 2 peers in `az-a` go SUSPECT within `zoneFailureWindowMs`. Both should remain SUSPECT for `zoneFailureGraceMs`. After the window, both transition DEAD.

3. **Grace doesn't apply across zones**: 1 peer in `az-a` and 1 in `az-b` go SUSPECT within window. Neither hits trigger threshold; both transition DEAD normally.

4. **Recovery during grace**: 2 peers in `az-a` go SUSPECT, 1 returns ALIVE during grace. Grace remains in effect; the other peer stays SUSPECT until grace expires (or it returns ALIVE itself).

5. **Multiple grace windows compose**: zone enters grace, expires, re-enters grace later. Each grace is independent.

`GossipStrategy.stratified.unit.test.ts`:

1. **Cross-zone slot is filled**: cluster of 9 nodes across 3 zones, fanout=3. Across 100 rounds, every cross-zone selection includes ≥1 peer from each non-local zone in *some* round.

2. **Single-AZ behavior unchanged**: cluster with `topology.mode = 'single-az'`. Selection behaves identically to pre-P2 random fanout (use a stable seed and compare).

3. **Cross-zone fanout > 1**: cluster of 9 nodes, `crossZoneFanout=2`. Each round selects ≥2 distinct cross-zone targets.

### Integration test

`az-blip.integration.test.ts`:

1. **3+3+3 cluster, AZ-C blip**: spin up 9 nodes in 3+3+3 layout. Use `InMemoryAdapter.partitionZones` (test helper introduced here for test purposes) to simulate AZ-C silence for `0.5 * zoneFailureGraceMs`. Verify:
   - No `member-left` events fired for AZ-C nodes
   - After heal, no `member-joined` events fired for them either (they were never marked left)
   - All AZ-C nodes return to ALIVE status

2. **Genuine AZ loss**: same setup, kill all AZ-C processes (no recovery). After `zoneFailureGraceMs`, mark-DEAD proceeds for all AZ-C nodes; `member-left` events fire.

3. **Gossip convergence under partition**: 3+3+3 cluster, write a state change to one node. Measure rounds-to-convergence for all other 8 nodes to see the change. With `crossZoneFanout=1`, expect convergence in ≤2 rounds (vs ≥3 with random fanout).

> **Note** — for #1 and #2 you'll need a test-only helper to simulate zone-level partitions in `InMemoryAdapter`. P2 may add this; document it as a test utility in `test/harnesses/zone-partition-helper.ts` and avoid putting it in production paths.

## Acceptance criteria

- [ ] All listed unit tests pass
- [ ] All listed integration tests pass
- [ ] Existing tests (unit + integration) still pass
- [ ] `npx tsc --noEmit` clean
- [ ] No new APIs leaked into `src/index.ts` unless documented
- [ ] `docs/DEPLOYMENT.md` mentions `zoneFailureGraceMs` tuning guidance

## Out of scope

- Don't add zone-aware quorum logic — that's P3
- Don't change Raft replication or heartbeat cadence — that's P4
- Don't add per-zone timeout tuning beyond the grace window — that's P4
- Don't add gossip metrics — observability work is P6

## Dispatch context

```
Implement Phase 2 from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P2-resilience.md.

Required reading (read all before coding):
- docs/specs/multi-az/00-system-context.md
- docs/specs/multi-az/02-design.md
- docs/specs/multi-az/phases/P1-topology-foundation.md (P2 depends on this)
- docs/specs/multi-az/phases/P2-resilience.md (your brief)

Earlier phases that have shipped: precursor, P1.

ZoneTopology is available — import it from src/cluster/topology/ZoneTopology.
Don't expand scope. Surface unstated dependencies.
```
