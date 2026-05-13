# Multi-AZ Design Proposal

This is the master design doc. It captures the principles, the topology model, the per-subsystem changes, and the risks. Phase briefs in `phases/` reference this for rationale; agents should read this fully before starting any phase.

## Why this is non-trivial

The codebase treats nodes as topologically equivalent. `zone` and `region` exist as fields on `NodeInfo.metadata` but are read in exactly one place (`ClusterRouting.getLocalityAwareNodes`) and ignored everywhere else. Quorum math, replication batching, failure detection, gossip fanout, hash placement, and leader election are all AZ-blind.

The two Raft correctness bugs we fixed mid-design had the same shape: dynamic-liveness was treated as authoritative for quorum. Multi-AZ is the inverse problem — *static topology* needs to enter quorum and placement decisions, not just liveness.

The goal isn't to bolt zones onto every primitive. It's to identify a small number of *load-bearing* policy points where AZ awareness changes the answer, leave everything else flat, and design those policy points so they degrade safely if zone metadata is missing or wrong.

## Design principles

1. **Zone is identity, not metadata.** A node's AZ is part of its bootstrap config and immutable for its lifetime. Cluster membership records carry `zone` as a first-class field, not a tag in a generic map. A node without a zone is rejected at startup if multi-AZ mode is enabled. Single-AZ deployments still work (`zone="default"`).

2. **Quorum is over configured topology, never liveness.** The precursor Raft fix established this for node-count quorum. The same principle extends to AZ quorum: zone count, zone weights, zone-spread requirements are computed from the configured cluster, not the gossip view.

3. **AZ-blind primitives stay AZ-blind.** Don't push zone awareness into Raft's wire format, log entries, or commit math. Push it into the *policies that select members* (placement, leader preference, replica spread). Raft itself stays the same.

4. **Eventually-consistent and strongly-consistent paths get different policies.** Class A (CRDT, eventual) needs zone-aware fanout, tombstone TTLs, and stale-read locality. Class B (Raft) needs zone-aware placement, leader stickiness, and bounded-staleness follower reads. Don't conflate them.

5. **Degrade safely under AZ loss.** A 3-AZ deployment must continue serving requests when one AZ goes dark — no stalls waiting for zone-quorum that can't form, no cascading mark-DEAD storms when a whole AZ stops gossiping at once.

6. **Cross-AZ links are the hot path.** Every cross-AZ message is ~5–10× the latency and ~10–100× the cost of intra-AZ. Default policies should minimize cross-AZ chatter (local heartbeats fast, cross-AZ heartbeats batched; local reads preferred; replication batches sized differently per link).

## Canonical 3-AZ topology

Three AZs: `az-a`, `az-b`, `az-c`. The recommended layouts:

| Cluster size | Layout | Survives 1 AZ loss | Survives 2 AZ loss |
|---|---|---|---|
| 3 | 1+1+1 | yes (2/3) | no (1/3) |
| 5 | 2+2+1 | yes worst case (3/5) | no (2/5 worst case) |
| 6 | 2+2+2 | yes (4/6) | no |
| 7 | 3+2+2 | yes worst case (4/7) | no |
| **9** | **3+3+3** | **yes (6/9)** | **no (3/9)** |

The library should:
- Default to 3+3+3 in docs and sample configs as the "safe production" shape
- Explicitly support 1+1+1 and 2+2+1 with clear "minimum viable" warnings
- Reject 4+1+0 / 5+0+0 layouts at boot when multi-AZ mode is enabled (any single-AZ majority is a footgun)
- Not pretend 2 AZs is acceptable — surface a clear error

## Per-subsystem changes (summary)

Each phase brief in `phases/` covers one or two of these. This is the index.

### Phase 1 — Topology foundation

- `BootstrapConfig.topology` — new config block (`mode`, `localZone`, `expectedZones`, `minZonesForQuorum`)
- `NodeId.zone` — promoted from metadata to first-class field when multi-AZ mode is on
- `ZoneTopology` — new service: single source of truth for zone queries
- `ClusterManager` — threads zone into membership records
- Harness: extend `RaftClusterHarness` with topology config

### Phase 2 — Resilience

- `FailureDetector` — per-zone circuit breaker. If N peers in same zone all SUSPECT within a small window, suppress mark-DEAD for `zoneFailureGraceMs` (default 3× failureTimeout)
- `GossipStrategy` — zone-stratified fanout: at least 1 cross-zone target per round, separate cross-zone fanout count

### Phase 3 — Placement and zone quorum

- `ZoneSpreadPlacement` — new strategy: returns N replicas from N distinct zones before duplicating
- `ZoneQuorumPolicy` — new policy: `majority-nodes | majority-zones`
- `QuorumDistributedLock` — opt-in `quorumPolicy` config
- `RaftEntityRegistry.transferToZone(entityId, zone)` — convenience API

### Phase 4 — Replication policies

- `ReplicationManager` — per-peer batch size and heartbeat cadence (cross-AZ peers: larger batches, slightly slower heartbeats)
- `CrdtEntityRegistry.tombstoneTTL` — function form: `(remoteZone) => number`. Default `sameZone ? 60s : 5min`

### Phase 5 — Bounded-staleness follower reads

- New read mode `READ_LOCAL_BOUNDED(maxStalenessMs)`:
  - Routes to local-zone follower
  - Refuses if follower's `lastApplied < leader.commitIndex - maxStalenessMs` (timestamp-based)
  - Falls back to leader read on staleness violation
  - **NOT** linearizable — explicit staleness contract
- `RaftEntityRegistry.readLocal(entityId, opts)` — new convenience API

### Phase 6 — App validation + 3+3+3 docs

- Per-app multi-AZ scenario test (`examples/<app>/test/multi-az.scenario.ts`)
- `docs/DEPLOYMENT.md` updated with canonical 3+3+3 topology
- `docs/examples/multi-az.md` — operator guide

## Decisions taken (and rejected alternatives)

### Raft leader preference (REJECTED)

Considered: `preferredLeaderZone` config that biases election timeouts. Rejected because:
- Operationally hazardous (surprise behavior on AZ failure)
- Latency benefit is small (`(electionTimeout)` once per leader churn vs `(replicationLatency)` per write)
- Better solved by client-side leader-aware routing

### Zone-weighted Raft voting (REJECTED)

Theoretically interesting (e.g., AZ with 2 nodes votes 0.5 each instead of 1 each). Rejected because:
- Hard to get right safely
- Low real-world value vs. just deploying 3+3+3
- Adds complexity to a primitive that should stay simple

### Multi-region support (DEFERRED)

Different latency budgets, different durability story. Separate project — out of scope.

### Automatic AZ-recovery rebalancing (DEFERRED)

Hooks exist (`RebalanceManager`, `ZoneTopology` events). Policy left to applications. The library provides the substrate, not the policy.

## Risks and tradeoffs

1. **Bounded-staleness follower reads are a new consistency contract.** Apps that adopt it will sometimes read stale data. The latency win is real; the footgun risk is real. Documentation must be unambiguous: "this is *not* linearizable; here's the staleness bound; here's when to use leader reads instead."

2. **`majority-zones` quorum costs a cross-AZ round-trip.** For coarse-grained locks (~seconds), invisible. For sub-100ms hot paths, hurts. Apps choose per use case, not via global flag.

3. **`ZoneSpreadPlacement` degrades when a zone is empty.** If AZ-C has zero nodes (full outage), 3-replica placement falls back to 2 zones (one zone gets 2 replicas). When AZ-C returns, replicas need to migrate. Rebalancer handles this; operators must understand the temporary degradation.

4. **`expectedZones` validation can mis-fire during rolling deploys.** Mid-deploy with old `expectedZones=[a,b,c]` and new `[a,b,c,d]`, old nodes reject `az-d` updates. Mitigation: an `extraZones` tolerance config that allows-but-warns during transition windows. Document this clearly for ops.

5. **CheckQuorum (precursor) interacts with the failure-detector grace window (P2).** CheckQuorum fires at `electionTimeoutMax` (~5–10s in production). FD grace is `~3 × failureTimeout` (~9s). They're independent — Raft steps down on quorum loss regardless of whether the FD has marked nodes DEAD. The user-visible behavior during a 5s AZ blip will be "Raft leader steps down, new leader elected, no member-left events." Surprising the first time. Test explicitly.

6. **Single-AZ deployments must stay first-class.** All multi-AZ behavior is opt-in via `topology.mode = 'multi-az'`. The default stays single-AZ, the default test suite stays the same. No behavior changes for existing users.

## Acceptance criteria for the design as a whole

After all phases ship, a deployer should be able to:

1. Configure a 9-node cluster across 3 AZs with one config block in `BootstrapConfig`.
2. See `zone` reported for every node in cluster introspection.
3. Run a 3+3+3 Raft cluster, kill one AZ entirely, see writes continue without interruption.
4. Run `cluster-collab` with `ZoneSpreadPlacement` and observe each room's replicas in distinct AZs.
5. Run `chat` with `READ_LOCAL_BOUNDED(500ms)` and observe presence reads served from local-AZ followers.
6. Acquire a `QuorumDistributedLock` with `quorumPolicy: 'majority-zones'` and verify both halves of a 1+2 partition correctly fail to acquire (no split-brain).
7. Read per-zone metrics (latency p99, gossip convergence, leadership location) on a standard observability dashboard.

If any of these is broken, the design hasn't shipped.
