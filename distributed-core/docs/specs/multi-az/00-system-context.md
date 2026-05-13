# System Context — Where AZ-Blind Assumptions Live

This document maps every load-bearing primitive in distributed-core relevant to multi-AZ work, and pinpoints where AZ-blind assumptions are encoded. It exists so each phase agent can avoid re-exploring the codebase. Read this once before starting any phase.

## High-level architecture

Distributed-core composes five layers:

```
┌────────────────────────────────────────────────────────────────────┐
│  Sample apps (cluster-collab, live-video, chat, kv-database, ...)  │
├────────────────────────────────────────────────────────────────────┤
│  Coordination primitives                                           │
│   - RaftEntityRegistry / CrdtEntityRegistry                        │
│   - DistributedLock / QuorumDistributedLock                        │
│   - ResourceRouter / RangeCoordinator                              │
│   - EventBus / PubSubManager                                       │
├────────────────────────────────────────────────────────────────────┤
│  Consensus + replication                                           │
│   - Raft (RaftNode, ElectionManager, ReplicationManager,           │
│           ReadIndexProtocol, RaftMembershipManager, RaftLog)       │
│   - CRDT registries (LWW with tombstone TTL)                       │
├────────────────────────────────────────────────────────────────────┤
│  Cluster membership + failure detection                            │
│   - ClusterManager (gossip, join/leave)                            │
│   - MembershipTable (ALIVE/SUSPECT/DEAD)                           │
│   - FailureDetector (heartbeat + active probing)                   │
├────────────────────────────────────────────────────────────────────┤
│  Transport (TCP / InMemory / WebSocket / Redis adapters)           │
│   - PeerMessaging (request/response + fire-and-forget)             │
└────────────────────────────────────────────────────────────────────┘
```

## NodeId today

```ts
// src/types.ts
export interface NodeId {
  id: string;
  address: string;
  port: number;
}

// Membership entries carry richer info, but most of it is metadata:
export interface NodeInfo {
  id: string;
  address: string;
  port: number;
  status: NodeStatus;
  metadata?: {
    address?: string;
    port?: number;
    role?: string;
    region?: string;   // present, almost never read
    zone?: string;     // present, almost never read
    tags?: Record<string, string>;
  };
}
```

Only `ClusterRouting.getLocalityAwareNodes()` (`src/routing/ClusterRouting.ts:79`) reads `metadata.zone`, and only when the caller passes `preferLocalZone: true`. Everywhere else, zone is invisible.

## Where quorum math lives

Three independent implementations of "is this a majority?" — all of them count nodes only, none of them count zones:

| File | Function | Formula |
|---|---|---|
| `src/cluster/raft/node/ReplicationManager.ts` | `calculateCommitIndex` | `Math.floor(clusterSize / 2) + 1` |
| `src/cluster/raft/node/ElectionManager.ts` | `runElection` (line 103-105) | same |
| `src/cluster/raft/membership/RaftMembershipManager.ts` | `hasMajority` | same |
| `src/cluster/raft/read/ReadIndexProtocol.ts` | `readIndex` | `Math.floor(members.length / 2)` (excludes self) |
| `src/cluster/locks/QuorumDistributedLock.ts` | `tryAcquire` (line 128) | `Math.floor(alive / 2) + 1` |
| `src/cluster/quorum/ClusterQuorum.ts` | `hasQuorum` | `Math.ceil(totalMembers / 2)` |

**Important precursor**: in `RaftNode`, `getVotingPeers()` previously returned `getAliveMembers()` — the dynamic gossip view. This caused two correctness bugs (split-brain in 5-node 2/3 partition; stale leader committing without majority). It was changed to return `stateMachine.clusterConfig.members.filter(...)` — the configured cluster, not the alive set. See `precursor-raft-fixes.md`. **Phase 1 assumes this fix is in place.**

## Where AZ-blind iteration lives

Anywhere that does `for (const peer of members)` without zone awareness. These are the policy points multi-AZ phases will modify:

| File | Lines | What it does | Phase that touches it |
|---|---|---|---|
| `src/cluster/raft/node/ReplicationManager.ts` | `initializeForLeadership` | Per-peer state init, uniform | P4 |
| `src/cluster/raft/node/ReplicationManager.ts` | `replicateToPeer` / `replicateToAll` | Uniform batch size, uniform heartbeat cadence | P4 |
| `src/cluster/raft/read/ReadIndexProtocol.ts` | `readIndex` | Heartbeats to all peers in parallel | P5 |
| `src/routing/ConsistentHashRing.ts` | `getNodes(key, count)` | Walks ring picking unique nodes — no zone check | P3 |
| `src/routing/ClusterRouting.ts` | `getLocalityAwareNodes` | Falls back to ring if local zone insufficient | P3 |
| `src/gossip/GossipStrategy.ts` | fanout selection | Random N peers, no zone stratification | P2 |
| `src/monitoring/FailureDetector.ts` | per-peer thresholds | One global timeout, no AZ correlation | P2 |
| `src/cluster/locks/QuorumDistributedLock.ts` | `tryAcquire` grants | Counts grants, no zone weighting | P3 |
| `src/messaging/EventBus.ts` | publish fanout | All subscribers, no zone-rendezvous | (deferred — not in initial waves) |

## Existing topology surface

There's a partial topology layer already:

- `src/cluster/topology/ResourceTopologyManager.ts` — tracks `NodeResourceCapacity` with `region`/`zone`/`role`/`capabilities`. Used for placement *recommendations* (introspection only — not enforcement).
- `src/cluster/topology/RebalanceManager.ts` — wraps `RebalancePolicy` + `AutoReclaimPolicy`, emits `ownership:gained` / `ownership:lost`.
- `src/routing/RebalancePolicy.ts` — recomputes ideal owners on join/leave, throttled.

None of these consult zone metadata for safety decisions. They're advisory layers. P1's `ZoneTopology` becomes the authoritative source they should consult instead of inventing their own zone-grouping logic.

## Configuration surface

`BootstrapConfig` (`src/config/BootstrapConfig.ts`) currently exposes:

```ts
constructor(
  seedNodes: SeedNodeInfo[],
  joinTimeout: number = 5000,
  gossipInterval: number = 1000,
  enableLogging: boolean = false,
  failureDetector?: FailureDetectorOptions,
  keyManager?: KeyManagerOptions,
  lifecycle?: LifecycleOptions,
)
```

P1 adds a `topology` block (see [phases/P1](./phases/P1-topology-foundation.md)).

`ClusterManager` constructor accepts `nodeMetadata: { region?, zone?, role?, tags? }` but only uses it in `getLocalNodeInfo()`. P1 promotes zone to a first-class field on the constructor and threads it into membership records.

## Raft layout (for Phase 4 / 5)

```
RaftNode
├─ ElectionManager     ← timer + vote counting
├─ ReplicationManager  ← per-peer nextIndex/matchIndex, AppendEntries
├─ ReadIndexProtocol   ← linearizable read barrier (leader-only today)
├─ ClientSessionTable  ← dedup
├─ RaftLog             ← persistent log (WAL + cache)
├─ RaftPersistentStateStore
├─ RaftStateMachine    ← clusterConfig lives here (authoritative member set)
├─ RaftRpcRouter       ← wraps PeerMessaging
└─ RaftSnapshotManager
```

Two facts that matter:

1. **`RaftStateMachine.clusterConfig.members`** is the configured cluster. It's updated only by committed `'config-change'` log entries. This is the Raft-canonical place to ask "who's in the cluster?" — P3 and P4 should consult it via `RaftNode.getVotingPeers()` rather than the gossip view.

2. **`ReadIndexProtocol`** is leader-only. `READ_LOCAL_BOUNDED` (P5) is a *new* read mode that runs on followers — it's not a modification of `ReadIndexProtocol`, it's a sibling protocol with its own staleness contract. Don't try to retrofit ReadIndex.

## Existing tests

Where to add new tests, by phase:

- P1/P2: `test/integration/cluster/topology/` (new directory)
- P3: `test/integration/cluster/raft/` and `test/integration/cluster/locks/`
- P4: `test/integration/cluster/raft/raft-multi-az.integration.test.ts` (new)
- P5: `test/integration/cluster/raft/bounded-staleness-reads.integration.test.ts` (new)
- P6: `examples/<app>/test/multi-az.scenario.ts` (per app)

The integration test harness lives at `test/harnesses/raft-cluster-harness.ts`. P1 should extend it to accept a topology config (3+3+3 layouts, etc.) so subsequent phases have a clean way to spin up multi-AZ test clusters.

## Things to read once before starting any phase

- `src/cluster/raft/node/RaftNode.ts` — particularly `getVotingPeers()` (sets the precedent for "configured, not alive")
- `src/cluster/raft/state/RaftStateMachine.ts` — `clusterConfig` mechanics
- `src/cluster/ClusterManager.ts` — gossip + membership wiring
- `src/config/BootstrapConfig.ts` — how config flows
- The phase brief you're working on
- The relevant test harness files

That's the floor. Specific phase briefs add their own required reading on top.
