# Phase 6 — App Validation and 3+3+3 Documentation

## Goal

Validate the multi-AZ design end-to-end by:

1. Adding multi-AZ scenario tests for each sample app
2. Writing operator documentation for canonical 3+3+3 deployment
3. Adding zone-tagged metrics across the metrics layer

This is the validation lap. If anything in P1–P5 doesn't work, P6 surfaces it. If everything works, P6 gives operators what they need to deploy with confidence.

## Why this phase last

P6 depends on P1+P3 at minimum (foundation + placement). Ideally P2, P4, P5 have all shipped — then P6 can showcase every feature in a working app. If only some have shipped, P6 still ships per-app scenarios for what's available; document the rest as "pending P{N}".

## Required reading

1. All earlier phase briefs (`P1`–`P5`)
2. `docs/specs/multi-az/01-use-cases.md` — workload taxonomy
3. `docs/DEPLOYMENT.md` — current deployment doc structure
4. `examples/` — every sample app
5. `src/observability/metrics/MetricsRegistry.ts` — current metrics layer

## Files to add or modify

### New files

- `docs/multi-az-deployment.md` — operator guide
- `examples/cluster-collab/test/multi-az.scenario.test.ts`
- `examples/live-video/test/multi-az.scenario.test.ts`
- `examples/chat/test/multi-az.scenario.test.ts`
- `examples/cluster-collab-raft/test/multi-az.scenario.test.ts`
- `examples/kv-database/test/multi-az.scenario.test.ts`
- `examples/queue-worker/test/multi-az.scenario.test.ts`
- `examples/room-ownership/test/multi-az.scenario.test.ts`
- `examples/room-ownership-raft/test/multi-az.scenario.test.ts`

### Modified files

- `src/observability/metrics/MetricsRegistry.ts` — automatic `zone` label on all metrics in multi-AZ mode
- `docs/DEPLOYMENT.md` — add a "Multi-AZ" section linking to the new operator guide
- `docs/ARCHITECTURE.md` — note the multi-AZ decisions and link to the design doc
- `docs/ROADMAP.md` — mark multi-AZ phases shipped

## Per-app scenarios

Each scenario test sets up a 3-AZ harness, runs the app's canonical workload, then exercises a failure mode.

### `cluster-collab`

**Scenario**: 3+3+3 layout, run the existing collab counter workload across all 9 nodes for 5 seconds. Kill all 3 nodes in `az-c`. Verify:
- Counters owned by az-c nodes are reclaimed within 500ms
- No duplicate ownership across the surviving 6 nodes
- All counter values are still readable on surviving nodes
- `member-left` events fire after `zoneFailureGraceMs` (P2) — not immediately

### `live-video`

**Scenario**: 3+3+3, 50 clients distributed across nodes, 10 rooms. Kill 1 node holding 4 rooms. Verify:
- Rooms reclaimed within 500ms
- Participants correctly reconnect to new owner
- Stats firehose continues for surviving rooms with no measurable disruption
- If P3 has shipped: rooms placed via `ZoneSpreadPlacement` have replicas in distinct zones

### `chat`

**Scenario**: 3+3+3 cluster, 30 chat rooms with topology manager. Partition `az-c` from `az-a` and `az-b`. Verify:
- Rooms hosted in az-a/az-b continue accepting messages
- Rooms hosted in az-c become unavailable from outside (but readable internally)
- After partition heals, az-c rooms catch up on missed presence updates
- If P5 has shipped: presence reads from local zone return within bounded staleness

### `cluster-collab-raft`

**Scenario**: 5-node 2+2+1 layout (Raft canonical). Partition the 1-node zone. Verify:
- Raft majority (2+2) continues writing
- Minority node correctly stalls
- Heal: minority catches up via log replication
- If P4 has shipped: cross-AZ replication batches as configured (verify via metrics)

### `kv-database`

**Scenario**: 3+3+3 cluster, write 100 keys distributed across ranges. Kill all of `az-c`. Verify:
- Surviving 2 zones continue serving keys whose ranges they own
- Keys whose ranges were owned by az-c nodes are unavailable until rebalance / recovery (document expected behavior)
- After az-c recovery, key availability is fully restored

### `queue-worker`

**Scenario**: similar to `kv-database` but with task queue. Verify enqueue/dequeue continues for surviving partitions; tasks queued on az-c are recovered after recovery.

### `room-ownership`

**Scenario**: 3+3+3 with `ZoneSpreadPlacement` (P3). Create 30 rooms. Verify each room's replicas span 3 distinct zones. Kill `az-c`. Verify each room still has at least 1 replica alive.

### `room-ownership-raft`

**Scenario**: same workload but Raft-backed. Combine with the Raft scenarios above to verify strong-consistency semantics.

## Metrics changes

The `MetricsRegistry` should automatically add a `zone` label to every metric when topology is in multi-AZ mode. Existing labels are preserved.

```ts
// src/observability/metrics/MetricsRegistry.ts
class MetricsRegistry {
  // ... existing fields
  private zoneTopology: ZoneTopology | null = null;

  setZoneTopology(topology: ZoneTopology): void { ... }

  // When emitting a metric, automatically include {zone: localZone}
  // alongside existing labels. If zoneTopology is null, no zone label.
  emit(name: string, value: number, labels: Record<string, string>): void {
    const augmented = this.zoneTopology
      ? { ...labels, zone: this.zoneTopology.getLocalZone() }
      : labels;
    // ... existing emit
  }
}
```

This is a non-breaking change — existing metrics dashboards continue to work, but multi-AZ deployments gain per-zone breakdowns automatically.

## Operator documentation

`docs/multi-az-deployment.md` should cover:

1. **Topology choices**: 3-node 1+1+1 (minimum viable), 5-node 2+2+1, 9-node 3+3+3 (recommended). Tradeoffs for each.
2. **Configuration**: sample `BootstrapConfig.topology` block. How to wire it into your app.
3. **Failure modes**: what happens when 1 AZ goes down, when 2 AZs go down, when cross-AZ links degrade.
4. **Tuning knobs**:
   - `zoneFailureGraceMs` (P2)
   - `quorumPolicy` (P3) — when to use `majority-zones`
   - `replication.crossZoneHeartbeatMs` (P4)
   - `tombstoneTTLMs` function form (P4)
   - `READ_LOCAL_BOUNDED` (P5) — when it's safe to use
5. **Monitoring**: which metrics to watch per zone (gossip convergence, leadership location, replication lag, lock-quorum decisions).
6. **Common pitfalls**: 4+1 layouts (don't), trying to use `majority-zones` in single-AZ mode (doesn't work), forgetting to set `expectedZones` (boot fails).

Aim for ~250–400 lines. Operator-grade prose, with code blocks.

## Test plan

Each per-app scenario IS a test. Runtime budget: each scenario should complete in <30s. If tests need real cross-AZ latency simulation, use the `tc netem`-style approach from `02-design.md` §7.3 — but that's optional and gates a separate "extended" test suite, not the default CI run.

Add a new top-level Jest config or test pattern for multi-AZ scenarios so they can be run as a group:

```bash
npx jest --testPathPattern='multi-az.scenario'
```

## Acceptance criteria

- [ ] Per-app scenario tests pass for every sample app
- [ ] `MetricsRegistry` emits zone-labeled metrics in multi-AZ mode
- [ ] `docs/multi-az-deployment.md` reviewed and complete
- [ ] `docs/DEPLOYMENT.md` updated
- [ ] `docs/ROADMAP.md` updated
- [ ] CI runs the new test pattern
- [ ] One or more sample apps demonstrate every shipped feature (P3 spread placement, P5 bounded reads, etc.)

## Out of scope

- Don't add new primitives beyond what P1–P5 shipped. If a primitive is missing, document "pending P{N}" and skip the relevant scenario.
- Don't refactor existing app code beyond what's needed for the multi-AZ scenario.
- Don't add multi-region support — that's a separate project.

## Dispatch context

```
Implement Phase 6 from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P6-app-validation.md.

Required reading:
- docs/specs/multi-az/00-system-context.md
- docs/specs/multi-az/01-use-cases.md (especially the per-app expectations)
- docs/specs/multi-az/02-design.md
- All earlier phase briefs (you'll touch surfaces from each)
- docs/specs/multi-az/phases/P6-app-validation.md (your brief)

Earlier phases shipped: {whichever — list before dispatch}.

If a phase hasn't shipped yet, document "pending P{N}" in the corresponding scenario and skip — don't try to implement the feature yourself.

Don't expand scope.
```
