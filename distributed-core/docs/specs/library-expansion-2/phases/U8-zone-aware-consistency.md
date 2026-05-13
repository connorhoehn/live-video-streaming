# U8 — Zone-aware consistency levels

## Goal

Extend `ConsistencyLevel` with `LOCAL_QUORUM` and `EACH_QUORUM`. Provide `computeZoneAwareThreshold` helper. `QuorumProtocol` (B2) consumes the helper to filter replicas + compute per-zone acks.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U8 (LAW)
2. `src/cluster/consistency/types.ts` — the enum to extend
3. `src/cluster/quorum/QuorumProtocol.ts` — needs to integrate
4. `src/cluster/topology/ZoneTopology.ts` — used for zone lookups
5. `src/cluster/partition/Partition.ts` — replica list source

## Files to modify
- `src/cluster/consistency/types.ts` — add `'LOCAL_QUORUM'`, `'EACH_QUORUM'` to `ConsistencyLevel`
- `src/cluster/consistency/ZoneAwareConsistency.ts` — NEW; `computeZoneAwareThreshold` + types
- `src/cluster/consistency/index.ts` — re-export
- `src/cluster/quorum/QuorumProtocol.ts` — extend `requiredAcks` / replica selection to consult `ZoneAwareThreshold` when level is zone-aware

### Tests
- `test/unit/cluster/consistency/ZoneAwareConsistency.unit.test.ts`
- `test/unit/cluster/quorum/QuorumProtocol.zoneAware.unit.test.ts`

### Public exports
Add to `src/index.ts`: `computeZoneAwareThreshold`, `ZoneAwareThresholdInput`, `ZoneAwareThreshold`.

## Concrete signatures
Lift from `00-system-context.md` § U8 verbatim.

## Implementation notes

### `computeZoneAwareThreshold`

For `LOCAL_QUORUM`:
- `targets` = partition replicas in `localZone`
- `requiredAcks` = `floor(localReplicas/2) + 1`
- `perZoneAcks`: undefined (single zone)

For `EACH_QUORUM`:
- `targets` = ALL partition replicas (across all zones)
- `requiredAcks` = sum across zones of `floor(zoneReplicas/2) + 1`
- `perZoneAcks` = map of zone → required acks for that zone

Edge case: a zone with 0 replicas (partition replicas don't span all zones) is treated as 0-required for `EACH_QUORUM` (no quorum needed in an empty zone).

### `QuorumProtocol` integration

In the existing `requiredAcks(partition, level)` logic:
- For `LOCAL_QUORUM` / `EACH_QUORUM`: throw if `zoneTopology` and `localZone` were not provided to the protocol's constructor.
- Otherwise call `computeZoneAwareThreshold(...)` and use the returned `targets` + `requiredAcks` (and `perZoneAcks` for EACH_QUORUM).
- For `EACH_QUORUM`, the threshold check is "each zone has hit its quota," not "total acks ≥ N."

Update `QuorumProtocolOptions` to optionally accept `zoneTopology: ZoneTopology` and `localZone: string`. Both REQUIRED for zone-aware levels; throw `UnsupportedConsistencyError` if missing.

`supportedLevels` advertisement extends to `[ONE, QUORUM, ALL, LOCAL_QUORUM, EACH_QUORUM]` when zoneTopology is provided; `[ONE, QUORUM, ALL]` otherwise.

## Test plan

### `ZoneAwareConsistency.unit.test.ts`
- Partition with 3 replicas across zones [za, zb, zc] (1 each):
  - `LOCAL_QUORUM` localZone=za → targets=[replica-za], required=1
  - `EACH_QUORUM` → targets=[all 3], required=3, perZoneAcks={za:1,zb:1,zc:1}
- Partition with 5 replicas across zones [za×3, zb×2]:
  - `LOCAL_QUORUM` localZone=za → targets=[3 replicas], required=2
  - `LOCAL_QUORUM` localZone=zb → targets=[2 replicas], required=2 (full majority of 2)
  - `EACH_QUORUM` → required=2+2=4, perZoneAcks={za:2,zb:2}
- Partition replicas don't span all zones:
  - `EACH_QUORUM` only requires acks from zones with replicas

### `QuorumProtocol.zoneAware.unit.test.ts`
- Mock setup with 3 replicas, zoneTopology, localZone. Build `QuorumProtocol` with these.
- `LOCAL_QUORUM`: replicas in other zones don't get the op
- `EACH_QUORUM`: all zones must hit quota; if one zone doesn't, threshold not reached
- Without zoneTopology + level=LOCAL_QUORUM: throws `UnsupportedConsistencyError`
- `supportedLevels` advertises correctly based on whether zoneTopology was supplied

## Acceptance
- [ ] All listed unit tests pass
- [ ] Existing B2 tests stay green
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks

## Out of scope
- DC-aware Raft (Raft groups scoped per-DC) — different problem
- Asynchronous cross-DC writes — that's C3
- Per-key consistency overrides — application-layer

## Dispatch context

```
Implement U8 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U8-zone-aware-consistency.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U8 is LAW)
2. docs/specs/library-expansion-2/phases/U8-zone-aware-consistency.md
3. src/cluster/quorum/QuorumProtocol.ts (you'll modify this)
4. src/cluster/topology/ZoneTopology.ts (existing zone primitive)

Extends ConsistencyLevel enum + integrates into QuorumProtocol. Existing B2 tests must stay green.

Worktree is your absolute working dir. Don't expand scope.
```
