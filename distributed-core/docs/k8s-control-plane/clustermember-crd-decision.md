# Decision: ClusterMember CRD vs derived from Pod/Endpoints/Lease

## Recommendation

**Do NOT create a `ClusterMember` CRD.**

Represent distributed-core peer state using existing Kubernetes primitives:

| Peer state | K8s primitive | Notes |
|---|---|---|
| "node is alive" | `Lease` (coordination.k8s.io/v1) | One Lease per node; operator renews via leader-election library |
| "node joined the cluster" | Pod `Ready=True` condition | Driven by readiness probe |
| "node's resources" | `ResourceClaim` status + `status.connectionString` | `RaftGroup` kind variant if needed |
| "peer list" | EndpointSlice for the headless Service | Always up to date; no extra reconciler needed |

## Why not a ClusterMember CRD

1. **Kubernetes already tracks pod lifecycle** via Pod conditions, EndpointSlices,
   and Lease heartbeats.  A `ClusterMember` CRD would duplicate this state and
   require a controller to keep it in sync — two sources of truth.

2. **Gossip handles liveness** — distributed-core's gossip layer already detects
   node failure within `GossipConfig.probeInterval` ms.  Exporting that state to
   a CRD adds latency and a write path that could lag under load.

3. **Operator consumers only need the endpoint list**, which EndpointSlice
   already provides with sub-second latency via the informer cache.

4. **Lease heartbeats are sufficient for leader visibility** — the operator's
   leader-election Lease (in `leaderElection.namespace`) already shows which
   node holds the lock.

## Implementation pattern

Instead of a CRD, the operator writes a single-field annotation onto the
pod whenever the gossip membership changes:

```
annotations:
  dcore.io/cluster-member-state: "joined"  # or "left", "suspected"
  dcore.io/cluster-view: "node-0,node-1,node-2"
```

This is readable by monitoring tools without a custom API group.

## Exception: RaftGroup resource claim

If the cluster is a Raft group that needs to be declared declaratively
(e.g., "I want a 3-node Raft group for my app"), use a `ResourceClaim`
with `spec.kind: raftGroup` (add to the kind enum in
`helm/distributed-core-crds/templates/resourceclaim.yaml`).  This covers
the "I want a cluster" use case without a separate ClusterMember kind.

## Status

Decision recorded 2026-05-06.  Revisit if:
- A consumer requires querying peer state via `kubectl get clustermember`
- Peer state needs to be reconciled by a controller other than the operator
- The annotation-based approach proves too coarse for observability needs
