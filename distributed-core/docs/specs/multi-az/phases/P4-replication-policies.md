# Phase 4 — Replication Policies (Raft Batching + CRDT Tombstone TTL)

## Goal

Tune cross-AZ replication to be efficient and durable:

1. **Per-peer Raft replication policy**: cross-AZ peers receive larger AppendEntries batches at slightly slower heartbeat cadences. Reduces cross-AZ bandwidth without hurting consensus correctness.

2. **Zone-aware CRDT tombstone TTL**: tombstones bound for cross-AZ peers persist longer than intra-AZ tombstones. Prevents resurrection of deleted entries after cross-AZ partition heals.

## Why this phase

In production with real network costs:
- A 9-node Raft cluster with 50ms heartbeats and 6 cross-AZ peers per node sends 720 cross-AZ messages/sec just on heartbeats. With per-peer cross-AZ batching at 150ms cadence, that drops to 240/sec — a 3× reduction with no correctness change.
- CRDT tombstones GC'd at 60s are fine intra-AZ but dangerous cross-AZ — a node disconnected for 90s during a cross-AZ blip rejoins and resurrects deleted entries. Zone-aware TTL (60s same-zone, 5min cross-zone) closes that window.

## Why P4 is independent of P5

P4 changes how Raft *replicates* (leader → follower). P5 changes how *clients read* (clients → follower). They share no code paths and can be merged in either order.

## Required reading

1. `docs/specs/multi-az/00-system-context.md`
2. `docs/specs/multi-az/02-design.md` (especially §4.4 part B.3 and §4.7)
3. `docs/specs/multi-az/phases/P1-topology-foundation.md`
4. `src/cluster/raft/node/ReplicationManager.ts` — current per-peer state and uniform batching
5. `src/cluster/entity/CrdtEntityRegistry.ts` — current tombstone TTL handling
6. `src/cluster/raft/types.ts` — current `RaftConfig` shape

## Files to add or modify

### Modified files

- `src/cluster/raft/node/ReplicationManager.ts` — per-peer batch and heartbeat config
- `src/cluster/raft/types.ts` — extend `RaftConfig` with optional `replication.zones` policy
- `src/cluster/raft/node/RaftNode.ts` — pass `ZoneTopology` and policy to `ReplicationManager`
- `src/cluster/entity/CrdtEntityRegistry.ts` — `tombstoneTTL` becomes a function (with backwards-compat for constants)

### New tests

- `test/unit/cluster/raft/node/ReplicationManager.zoneAware.unit.test.ts`
- `test/unit/cluster/entity/CrdtEntityRegistry.zoneTtl.unit.test.ts`
- `test/integration/cluster/raft/raft-multi-az-replication.integration.test.ts`

## API additions

### Per-peer replication config in RaftConfig

```ts
// src/cluster/raft/types.ts
export interface ZoneReplicationPolicy {
  /** Heartbeat interval for peers in the same zone as this node. */
  intraZoneHeartbeatMs: number;
  /** Heartbeat interval for peers in a different zone. */
  crossZoneHeartbeatMs: number;
  /** AppendEntries batch size for intra-zone peers. */
  intraZoneBatchSize: number;
  /** AppendEntries batch size for cross-zone peers. */
  crossZoneBatchSize: number;
}

export interface RaftConfig {
  // ... existing fields
  /**
   * Optional zone-aware replication policy. When set AND a ZoneTopology
   * is wired into the RaftNode, ReplicationManager uses per-peer policies
   * derived from the topology. When not set, behavior matches existing
   * uniform replication (single heartbeat interval, single batch size).
   */
  replication?: ZoneReplicationPolicy;
}

export const DEFAULT_ZONE_REPLICATION: ZoneReplicationPolicy = {
  intraZoneHeartbeatMs: 50,
  crossZoneHeartbeatMs: 100,
  intraZoneBatchSize: 100,
  crossZoneBatchSize: 250,
};
```

### ReplicationManager changes

The current `ReplicationManager` has a single `heartbeatIntervalMs` driving a single `setInterval`. P4 splits this into two timers (intra and cross) when zone-aware mode is on.

Sketch:

```ts
class ReplicationManager extends EventEmitter<ReplicationManagerEvents> {
  // ... existing fields
  private intraZoneTimer: ReturnType<typeof setInterval> | null = null;
  private crossZoneTimer: ReturnType<typeof setInterval> | null = null;
  private zoneTopology: ZoneTopology | null = null;
  private zonePolicy: ZoneReplicationPolicy | null = null;

  constructor(
    heartbeatIntervalMs: number,
    maxBatchSize: number,
    quorumStaleMs: number,
    // NEW (optional):
    zoneTopology?: ZoneTopology,
    zonePolicy?: ZoneReplicationPolicy,
  ) { ... }

  startHeartbeats(ctx: ReplicationContext): void {
    if (this.zoneTopology && this.zonePolicy) {
      this.startZoneAwareHeartbeats(ctx);
    } else {
      this.startUniformHeartbeats(ctx);  // existing behavior
    }
  }

  private startZoneAwareHeartbeats(ctx: ReplicationContext): void {
    // Two timers:
    // - intraZoneTimer fires every intraZoneHeartbeatMs, replicates to peers
    //   in topology.getLocalZone()
    // - crossZoneTimer fires every crossZoneHeartbeatMs, replicates to peers
    //   in OTHER zones
    // Both update lastContactMs identically; CheckQuorum logic unchanged.
  }

  // replicateToPeer accepts an effective batch size derived from the peer's zone
  async replicateToPeer(
    peerId: string,
    ctx: ReplicationContext,
  ): Promise<number> {
    const effectiveBatchSize = this.batchSizeForPeer(peerId);
    // ... existing logic but use effectiveBatchSize
  }

  private batchSizeForPeer(peerId: string): number {
    if (!this.zoneTopology || !this.zonePolicy) return this.maxBatchSize;
    const peerZone = this.zoneTopology.getZoneFor(peerId);
    const localZone = this.zoneTopology.getLocalZone();
    return peerZone === localZone
      ? this.zonePolicy.intraZoneBatchSize
      : this.zonePolicy.crossZoneBatchSize;
  }
}
```

### CRDT tombstone TTL becomes a function

```ts
// src/cluster/entity/CrdtEntityRegistry.ts
export interface CrdtEntityRegistryOptions {
  // ... existing fields
  /**
   * Tombstone TTL.
   *
   * When a number: same TTL for all peers (existing behavior).
   * When a function: TTL is derived per-peer; useful for multi-AZ
   * deployments where cross-zone partitions can be longer than
   * intra-zone blips.
   *
   * Default in single-AZ mode: 60_000ms.
   * Default in multi-AZ mode: ({ remoteZone, localZone }) =>
   *   remoteZone === localZone ? 60_000 : 5 * 60_000
   */
  tombstoneTTLMs?:
    | number
    | ((ctx: { remoteZone: string; localZone: string }) => number);
}
```

When tombstone GC runs, it iterates tombstones and computes the effective TTL using the configured policy. The "remote zone" for a tombstone is the zone the tombstone is bound for (the originating node's zone, derived via `ZoneTopology.getZoneFor`).

If `ZoneTopology` isn't wired into `CrdtEntityRegistry`, the function form falls back to constant `60_000`. The function form is opt-in.

## Behavior changes

**Single-AZ deployments**: no change. `ZoneTopology` not wired → uniform replication behavior, constant tombstone TTL.

**Multi-AZ deployments without `replication` config**: no change (uniform replication continues working).

**Multi-AZ deployments with `replication` config and `ZoneTopology`**: per-peer batching and heartbeat. CheckQuorum semantics are unchanged.

## Test plan

### Unit tests

`ReplicationManager.zoneAware.unit.test.ts`:

1. **Uniform mode unchanged**: existing `ReplicationManager.test.ts` tests pass without modification.
2. **Two timers when zone-aware**: with `zoneTopology` and `zonePolicy` provided, observe two distinct intervals firing.
3. **Per-peer batch size**: mock 4 peers (2 intra, 2 cross) and verify `replicateToPeer` requests `intraZoneBatchSize` for intra and `crossZoneBatchSize` for cross.
4. **CheckQuorum still fires**: simulated cross-AZ partition (lastContactMs not updated for cross-AZ peers) → `quorum-lost` emitted.
5. **stopHeartbeats clears both timers**: no leaked intervals.

`CrdtEntityRegistry.zoneTtl.unit.test.ts`:

1. **Constant TTL backwards-compat**: existing tests pass.
2. **Function TTL with topology**: same-zone tombstones GC'd at intra-zone TTL; cross-zone tombstones survive longer.
3. **Function TTL without topology**: falls back to 60s constant (no topology → no zone awareness).
4. **GC runs at correct cadence**: existing GC interval logic unchanged.

### Integration test

`raft-multi-az-replication.integration.test.ts`:

1. **9-node 3+3+3 with zone replication policy**: configure cluster, propose 1000 entries on the leader, measure:
   - Total cross-AZ messages sent (compare to baseline uniform replication)
   - End-to-end commit latency (should be similar — batching offsets slower heartbeat cadence)
   - CheckQuorum doesn't fire under normal conditions

2. **Cross-AZ partition with batching**: 9-node 3+3+3, partition 1 zone. Verify the leader's cross-AZ heartbeats correctly hit the staleness threshold and CheckQuorum fires (same as before P4, just slower cadence).

3. **CRDT zone-aware tombstone TTL**: 6-node 2+2+2 cluster with `CrdtEntityRegistry`. Delete an entity. Partition az-c for 90s (longer than intra-zone TTL but shorter than cross-zone TTL). Heal partition. Verify the entity stays deleted (no resurrection).

4. **Tombstone GC under intra-zone TTL**: same setup, but partition node-A in az-a from node-B in az-a only (intra-zone partition, very rare). After intra-zone TTL expires, tombstone is GC'd as expected.

## Acceptance criteria

- [ ] Unit + integration tests pass
- [ ] Existing tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Cross-AZ heartbeat reduction visible in test metrics (≥2× reduction with default policy)
- [ ] No new APIs in `src/index.ts` unless documented
- [ ] `docs/DEPLOYMENT.md` documents the zone replication policy with sample config

## Out of scope

- Don't add bounded-staleness reads — P5
- Don't change quorum logic — P3 owns quorum changes; this phase only changes *batching/cadence*
- Don't add new metrics labels — P6

## Dispatch context

```
Implement Phase 4 from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P4-replication-policies.md.

Required reading:
- docs/specs/multi-az/00-system-context.md
- docs/specs/multi-az/02-design.md
- docs/specs/multi-az/phases/P1-topology-foundation.md
- docs/specs/multi-az/phases/P4-replication-policies.md (your brief)

Earlier phases that have shipped: precursor, P1. (P2 and P3 may or may not have shipped; your work is independent.)

ZoneTopology is available. Don't expand scope.
```
