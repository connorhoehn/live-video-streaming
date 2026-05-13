# Use Cases and Consistency Taxonomy

This document captures what distributed-core is *used for* and groups those use cases into consistency classes. The classification drives every design choice in `02-design.md`. Agents should skim this to understand which workload constraints their phase is satisfying.

## Sample apps inventory

| App | What it does | Class | Write rate | Failover SLA |
|---|---|---|---|---|
| `cluster-collab` | Collaborative counters, owned per-node, eventual sync | A | ~50/s | ~500ms |
| `cluster-collab-raft` | Same workload, Raft-backed for linearizable consistency | B | ~50/s | 5–10s |
| `live-video` | Live SFU with exclusive room ownership, 100Hz stats | A | ~5000/s | hard reconnect |
| `chat` | Rooms with topology-aware scaling and HA replication | C | medium-high | interactive |
| `kv-database` | Range-partitioned KV store | A | low | seconds |
| `queue-worker` | Range-partitioned task queue | A | low-medium | seconds |
| `room-ownership` | Exclusive room ownership via CRDT registry, partition-safe | A | low | ~500ms |
| `room-ownership-raft` | Same with Raft for strong ownership | B | low | 5–10s |
| `cluster-facade` | Demonstrates pluggable consistency model swap | A/B | demo | demo |
| `api-server` | HTTP-like cluster API with router | n/a | low | n/a |
| `management-agent` | Diagnostics + chaos injection (observability) | n/a | n/a | n/a |
| `cluster-multinode` | Real multi-process TCP cluster (the only cross-process example) | n/a | demo | n/a |
| `cluster-redis` | Two-node demo using Redis as PubSub transport | A | low | n/a |

## Consistency classes

### Class A — Eventual consistency, distributed ownership

**Pattern**: No leader. Resources owned by the node that claims them. Updates fan out via PubSub. Followers see slightly stale state.

**Workloads**: `cluster-collab`, `live-video`, `kv-database`, `queue-worker`, `room-ownership`, `chat` (when not using HA replication mode).

**Multi-AZ implications**:
- No single leader to pin to an AZ.
- Replica placement is the *durability* primitive. Without zone-spread, two replicas can land in the same AZ and a single AZ failure loses both.
- Cross-AZ replication latency is acceptable because the writes are async (publish-and-forget).
- Partition behavior: split-brain is *possible*. Two halves of a partition can each claim the same resource. Manual remediation or fencing tokens required for safety-critical workloads.

**What this class needs from multi-AZ design**:
1. `ZoneSpreadPlacement` (P3) so replicas land in distinct AZs.
2. Zone-aware tombstone TTL (P4) so cross-AZ partition heals don't resurrect deleted entries.
3. Zone-stratified gossip fanout (P2) so ownership changes converge in 1 round across AZs, not 2+.
4. Per-zone failure detection grace (P2) so an AZ blip doesn't mark every node DEAD.

### Class B — Strong consistency, Raft-backed

**Pattern**: One Raft leader. All writes go through the leader. Linearizable reads/writes. Minority partition stalls; majority continues.

**Workloads**: `cluster-collab-raft`, `room-ownership-raft`, the `cluster-facade` Raft demo.

**Multi-AZ implications**:
- Cluster sizing is a hard constraint. With 3 AZs, the canonical layouts are 1+1+1 (3-node), 2+2+1 (5-node), or 3+3+3 (9-node). 4+1+0 layouts must be rejected — losing the 4-node AZ leaves 1+0=1, no quorum.
- Leader can be in any AZ. Cross-AZ replication latency adds to write latency.
- Linearizable reads are leader-only today, which means cross-AZ read latency for non-local clients.
- Election is term-bounded: even with `electionTimeoutMaxMs=1s`, a leader-AZ failure means 1s+ unavailability.

**What this class needs from multi-AZ design**:
1. Quorum-vs-config (precursor) — already done. Leader can't shrink its quorum view.
2. CheckQuorum (precursor) — already done. Stale leader steps down.
3. Per-peer replication batching (P4) — cross-AZ peers get larger batches and slightly slower heartbeats to bound bandwidth.
4. Bounded-staleness follower reads (P5) — let read-heavy clients (chat presence, video room state) read locally with a staleness contract.

### Class C — Application-driven topology

**Pattern**: Application code (via `ChatTopologyManager` or similar) decides placement based on capacity, region preference, expected load. Backed by Class A or B underneath.

**Workloads**: `chat` with topology manager, `pipelines`.

**Multi-AZ implications**:
- App-layer concern. The library provides primitives (`ZoneTopology`, `ZoneSpreadPlacement`, `transferToZone`); the app composes them.
- Leader/owner placement decisions are policy that lives in the app, not the library.

**What this class needs from multi-AZ design**:
1. `ZoneTopology` service (P1) — single source of truth the app can query.
2. Zone-aware ownership transfer API (P3) — `RaftEntityRegistry.transferToZone(entityId, zone)`.
3. Zone-tagged metrics (P6) — apps need observability to make placement decisions.

## Why the design has the shape it does

The design choices in `02-design.md` are constrained by these workloads, in priority order:

1. **Live video and chat** are the latency-critical workloads. Cross-AZ heartbeat cost matters. → P4 (per-peer replication policy) + P5 (local-AZ reads).
2. **Room ownership and locks** are the correctness-critical workloads. Split-brain across AZs can corrupt state. → P3 (zone-quorum locks) + zone-spread placement.
3. **Counters and queues** are the throughput workloads. They tolerate eventual consistency. → P2 (resilience under AZ loss) is sufficient.
4. **Raft-backed apps** need the Raft fixes to land first. → Precursor (must merge before P1).

The design deliberately does *not* try to make every primitive zone-aware. It picks the load-bearing surfaces (placement, quorum, replication policy, failure detection) and leaves everything else flat.
