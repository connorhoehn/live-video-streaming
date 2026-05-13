# Multi-AZ Deployment Guide

Operator guide for deploying distributed-core across three availability zones. This is the recommended production topology — tolerates a single-AZ failure with no manual intervention.

## TL;DR

```ts
import { Cluster, BootstrapConfig } from 'distributed-core';

const config = new BootstrapConfig(
  seedNodes,        // see "Seed nodes" below
  500,              // joinTimeout
  1000,             // gossipInterval
  false,            // enableLogging
  {                 // failureDetector
    heartbeatInterval: 1000,
    failureTimeout: 3000,
    deadTimeout: 6000,
    // P2 zone-grace knobs (auto-derived from the timers above):
    // zoneFailureTrigger: 2,
    // zoneFailureWindowMs: 2000,
    // zoneFailureGraceMs: 9000,
  },
  {},               // keyManager
  {},               // lifecycle
  {},               // seedHealth
  {                 // topology — the multi-AZ block
    mode: 'multi-az',
    localZone: 'az-a',
    expectedZones: ['az-a', 'az-b', 'az-c'],
    minZonesForQuorum: 2, // default for 3 AZs
  },
);
```

That's the minimum viable config. The rest of this doc covers the choices behind it.

## Choosing a topology

Distributed-core supports any number of AZs but optimizes for **three**. The recommended layouts:

| Cluster size | Layout | Survives 1 AZ loss | Survives 2 AZ loss | Notes |
|---|---|---|---|---|
| 3 | 1+1+1 | yes (2/3 majority) | no | Minimum viable. Do not run production with this. |
| 5 | 2+2+1 | yes worst case (3/5) | no | OK for moderate workloads. The 1-node AZ is a witness. |
| 6 | 2+2+2 | yes (4/6) | no | Symmetric, simple operationally. |
| 7 | 3+2+2 | yes worst case (4/7) | no | Common in mixed-instance fleets. |
| **9** | **3+3+3** | **yes (6/9)** | **no** | **Recommended production topology.** |

### What to avoid

- **2-AZ deployments**. There is no safe quorum split across two AZs. Avoid.
- **4+1+0 / 5+0+0 layouts**. A single AZ holds majority — losing it kills the cluster. Single-AZ majorities are footguns; the bootstrap validation rejects them when `mode === 'multi-az'`.
- **Even total cluster sizes when AZs are unbalanced** (e.g., 4+2+2 = 8). Quorum math is fine, but a tied vote becomes more likely on flaky links. Prefer odd totals.

## Configuration reference

### `BootstrapConfig.topology`

```ts
interface TopologyConfig {
  mode: 'single-az' | 'multi-az';
  localZone?: string;            // required when mode === 'multi-az'
  expectedZones?: string[];      // required when mode === 'multi-az'
  minZonesForQuorum?: number;    // default: floor(expectedZones.length / 2) + 1
  allowExtraZones?: boolean;     // default: false
}
```

**Validation rules** (enforced at startup):
- `mode === 'multi-az'` requires `localZone` and `expectedZones`
- `localZone` must appear in `expectedZones`
- `expectedZones.length < 2` is rejected (multi-AZ with 1 zone is nonsense)
- `expectedZones.length === 2` is **warned about**, not rejected — there's no safe quorum story
- `minZonesForQuorum` must be `>= 1` and `<= expectedZones.length`

### `allowExtraZones` (rolling-deploy escape hatch)

During a rolling deployment that adds a new AZ, you'll have a transient state where some nodes' `expectedZones` is stale. Set `allowExtraZones: true` cluster-wide first, deploy the new AZ, then flip back to `false`.

### Tuning knobs (subsystem-by-subsystem)

#### Failure detector zone grace (P2)

```ts
{
  failureDetector: {
    zoneFailureTrigger: 2,           // peers in same zone needed to arm grace
    zoneFailureWindowMs: 2000,       // window for trigger detection
    zoneFailureGraceMs: 9000,        // how long to suppress mark-DEAD
  }
}
```

**When to tune**: if you see member-left events firing for whole AZs during transient cross-AZ blips, raise `zoneFailureGraceMs`. If you want faster failure detection at the cost of more spurious events, lower it.

**Defaults**: derived from your timer choices — `2 * heartbeatInterval` for the window, `3 * failureTimeout` for the grace.

#### Gossip stratification (P2)

```ts
new GossipStrategy(localId, transport, gossipInterval, enableLogging, {
  zoneTopology,                      // pass the cluster's ZoneTopology
  crossZoneFanout: 1,                // cross-zone targets per round
});
```

**When to tune**: increase `crossZoneFanout` to 2 if you have a large cluster (>15 nodes) and observe slow cross-AZ convergence. Most deployments are fine at 1.

#### Quorum policy on locks (P3)

```ts
new QuorumDistributedLock(nodeId, pubsub, cluster, {
  quorumPolicy: 'majority-zones',   // require multi-zone witness
  zoneTopology,
});
```

**When to use**: for safety-critical exclusive ownership where AZ-level partitions must NOT produce divergent state (financial, billing, scheduling). Adds one cross-AZ round-trip per lock acquisition — usually invisible for coarse-grained locks (>1s lifetime).

**When NOT to use**: high-throughput, fine-grained locks (<100ms) where the cross-AZ RTT becomes the bottleneck. Stay on `'majority-nodes'`.

#### Replica placement (P3)

```ts
import { ZoneSpreadPlacement, ConsistentHashRing } from 'distributed-core';

const placement = new ZoneSpreadPlacement(ring, zoneTopology);
const replicas = placement.getNodes(key, /* replicationFactor */ 3);
// Returns 3 nodes from 3 distinct zones — survives single-AZ loss.
```

**When to use**: any data with a replication factor ≥ 2. Without zone-spread, two replicas can land in the same AZ and a single-AZ failure loses both.

#### Raft replication batching (P4)

```ts
const raftConfig: RaftConfig = {
  // ...
  replication: {
    intraZoneHeartbeatMs: 50,
    crossZoneHeartbeatMs: 100,      // 2x the cadence — half the bandwidth
    intraZoneBatchSize: 100,
    crossZoneBatchSize: 250,        // 2.5x the batch — better amortization
  },
};
```

Reduces cross-AZ Raft chatter ~3× without affecting commit latency for steady-state workloads.

#### CRDT zone-aware tombstone TTL (P4)

```ts
new CrdtEntityRegistry(nodeId, {
  tombstoneTTLMs: ({ remoteZone, localZone }) =>
    remoteZone === localZone ? 60_000 : 5 * 60_000,
  zoneTopology,
});
```

Closes the resurrection window: a node isolated across AZs for >60s but <5min cannot resurrect deleted entries when it rejoins.

#### Bounded-staleness reads (P5)

```ts
const record = await registry.readLocal(entityId, {
  maxStalenessMs: 500,
  fallbackToLeader: true, // default
});
```

**This read is NOT linearizable.** It returns state that may be up to `maxStalenessMs` old. Use the existing read path (no opts) for linearizable semantics.

**When to use**: read-heavy workloads where local-AZ latency matters and a sub-second staleness window is acceptable — chat presence, video room state, dashboard queries.

**When NOT to use**: anything safety-critical (locks, exclusive ownership, financial state).

## Failure mode reference

### Single AZ goes silent (gossip blip)

What happens (with P2 grace window enabled):
1. Heartbeats to silent AZ start failing.
2. Peers in that AZ transition to SUSPECT (membership update fires normally).
3. The zone grace window arms — N peers in same zone went SUSPECT in a tight window.
4. SUSPECT→DEAD transitions are suppressed for `zoneFailureGraceMs` (~9s default).
5. If the AZ recovers within the grace window, peers transition back to ALIVE with no member-left events fired.
6. If not, mark-DEAD proceeds normally after grace expires.

### Single AZ goes down hard (all nodes dead)

Same as above, except step 5 doesn't happen — mark-DEAD storms after grace, app code receives the member-left events. The cluster continues serving with the surviving 6 nodes (3+3+3 layout). Raft writes continue with majority of 6/9. Locks under `majority-zones` policy continue serving (2 of 3 zones still healthy).

### Cross-AZ network partition (asymmetric)

E.g., AZ-A reaches AZ-B but not AZ-C. Cluster behavior:
- Each node sees a different liveness view.
- Raft uses configured-cluster majority (NOT the gossip view), so split-brain is impossible — only one partition can have majority.
- Locks under `majority-zones` correctly fail in BOTH halves of an asymmetric partition where neither half has 2 zones reachable.
- Locks under `majority-nodes` may grant in the majority-of-nodes half — which is correct *if* the cluster topology guarantees the node-majority half always has zone-majority. In 3+3+3 it does; in 3+2+0 it does not.

### Two AZs go down

Cluster loses majority. Raft stalls (refuses writes). Reads under `readLocal` continue serving from the surviving AZ within the staleness window, then start failing back to leader (which can't be reached). Operators must restore at least one of the failed AZs to recover.

## Monitoring checklist

Each metric ships with a `zone` label when `MetricsRegistry.setZone(localZone)` is called during bootstrap.

Watch:
- `cluster.gossip.convergence_ms{zone}` — per-zone gossip convergence; spikes mean cross-AZ network issues
- `failure_detector.node_suspected.total{zone}` — burst patterns indicate an AZ blip
- `failure_detector.zone_grace.armed.total{zone}` — fires when zone grace activates
- `raft.leader.elections.total{zone}` — repeated elections from one zone signals a sticky-flapping leader
- `raft.replication.lag_ms{zone="cross"}` vs `{zone="intra"}` — sanity-check replication batching tuning
- `quorum_lock.acquire.satisfied.total{policy="majority-zones",mode}` — lock-quorum decisions; `mode="rejected"` spikes mean partition behavior

## Common pitfalls

1. **Forgetting to set `localZone`** — bootstrap will throw at startup. This is intentional; multi-AZ mode requires explicit zone assignment.

2. **Mismatched `expectedZones` across nodes during deploys** — nodes may reject each other's membership updates. Use `allowExtraZones: true` during transitions.

3. **Mixing `majority-zones` quorum with single-AZ deployments** — throws at lock construction. Either enable multi-AZ mode or stay on `majority-nodes`.

4. **Using `readLocal` for safety-critical reads** — silent correctness bug. The API is explicit (must call `readLocal`, not `read`), and the staleness contract is documented; but the burden is on the developer to choose right.

5. **Aggressive `zoneFailureGraceMs` (too short)** — defeats the purpose. The grace should be larger than typical cross-AZ blip duration; default 9s handles most deploys.

6. **Tuning Raft replication for cross-AZ before measuring intra-AZ baseline** — apply the defaults first, observe, then tune. The `DEFAULT_ZONE_REPLICATION` policy is sized for typical EC2 cross-AZ latencies.

## Sample apps with multi-AZ scenarios

See `examples/<app>/test/multi-az.scenario.test.ts` for canonical scenarios per workload (chat, live-video, room-ownership, etc.). These are the integration tests that validated the multi-AZ design end-to-end.

## See also

- `docs/specs/multi-az/02-design.md` — full design rationale
- `docs/specs/multi-az/00-system-context.md` — architecture map
- `docs/ARCHITECTURE.md` — distributed-core architecture overview
- `docs/DEPLOYMENT.md` — general deployment guide
