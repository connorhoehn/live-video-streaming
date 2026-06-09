# ADR-003: Intelligent Routing &amp; Topology Management

**Status:** Accepted
**Wave:** 4 of the post-IVS-parity hardening sequence.
**Supersedes / extends:** the existing full-mesh fan-out fabric.
**Synthesizes:** 10-agent extensibility audit (`tasks/{ae7db3fd5a9da11ed,
a1998eb215c3dc6dc, a8bc47efc86cde0a9, a0da853539d2eb60f, a84557ffc5af3154e,
a3ea9e3e8ffb1105a, a192f8db4ca1acafd, a756c456389de30de, af9e44f2adff4dfb8,
a629831712bf5bcfd}.output`).

## Context

The current SFU forms a full mesh by default:

- `MeshPipeManager._scan()` (src/mesh/MeshPipeManager.js:285–294) pairs every
  pod with every other pod at boot.
- `fanOutProducer()` (line 469) sends `mesh.pipe.produce` to every cluster
  member immediately, with `MESH_FANOUT_FILTER_ENABLED` defaulting OFF.
- Placement is per-channel at WHIP-claim only
  (`ChannelRouter._maybePlacementRedirect`, line 1069); no room-affinity, no
  cell, no leader.

For a 6-peer hangout spread across 3 pods: 24 piped producers + 3 pipe-pairs,
none of which exist if all 6 peers land on one pod. Consumer count itself
(`N(N-1)` per room) is the SFU-shape inevitability; the **avoidable**
amplification is the cross-pod fan-out where the room could have fit on one
pod entirely.

## Decision

Adopt a **cell-of-one** default topology — a single owning pod per room hosts
all producers AND consumers — with the existing mesh fabric retained as a
demand-lazy spill primitive for rooms that exceed one pod's capacity.

**No producer migration.** mediasoup producers are bound to their WebRTC
transport (Agent 3); the only safe relocation primitive is subscriber-side
WHEP 307 pickoff (already present at `src/handlers/api/whep.js:208` as
`tryEmit307Pickoff`).

**Strategy registry** for placement and fan-out filtering, modeled on the
Wave 3 recording-profiles pattern (Agent 5). Strategies live in LVS only,
not event-catalog — placement is an internal infra concern with no
cross-repo contract.

**Multi-region is explicitly out of scope** per the constitution (Agent 6).
The plan must NOT preclude it: `coordination.getMembers()` stays as the
membership facade, `viewerPodsForArn` returns are cluster-local, and
`enableSrtp` becomes a configurable env knob rather than hardcoded `false`.

## Topology

| Room shape | Pods involved | Pipes | Piped producers |
|---|---|---|---|
| Small room (≤ pod-capacity peers) | 1 — the owner | 0 | 0 |
| Overflow room (peers exceed capacity at runtime) | 2 — owner + buddy | 1 | producers × 1 |
| Pre-sharded large room (peer count ≥ 25 expected) | 2-4 cell members | cell-internal mesh | per cell-pair |
| Cross-room cluster-wide producer | N/A | 0 unless a viewer exists elsewhere | demand-lazy |

The pipe fabric (mesh) **is not removed**. It becomes opt-in via demand: a
pipe is created when the first cross-pod consumer needs to be wired, not at
pod boot. The idle-pipe sweep (`MeshPipeManager._sweepIdlePipes`, line 338,
default 5 min TTL) handles teardown.

## Strategy registry

New module: `src/cluster/strategies/` with a registry mirroring the Wave 3
recording-profile shape:

```js
// src/cluster/strategies/registry.js
const PLACEMENT_PIPELINE = [
  'room-affine',   // hard constraint: existing owner pod (if soft-cap OK)
  'overflow-buddy',// hard constraint: room's buddy pod under load spillover
  'load-aware',    // tiebreaker: existing composeLoadScore + capacity gate
];

const FANOUT_PIPELINE = [
  'viewer-only',   // existing roomMembership.getViewerPodsForArn filter
  // future: 'capacity-bounded', 'geo-aware'
];
```

Strategy interface (Agent 5):

```js
/**
 * PlacementStrategy: pure function, no class. Returns first non-null wins.
 */
const strategy = {
  id: 'room-affine',
  description: 'Stick new peers to the room\'s existing owner pod',
  async pick(ctx) {
    // ctx: { arn, roomId, peerLoadMap, membership, selfNodeId, channelMeta }
    return { redirect: ownerNodeId, reason: 'room-affine' } | { redirect: null };
  },
};
```

Configuration via `LVS_PLACEMENT_PIPELINE=room-affine,overflow-buddy,load-aware`
boot-time env (Agent 5). The existing `MESH_FANOUT_FILTER_ENABLED` boolean
becomes `LVS_FANOUT_PIPELINE=viewer-only` after the migration window.

## Placement algorithm composition

Per Agent 2 — weighted sum, not lexicographic, with hard gates:

**Phase 1 (hard exclusion):**

- Pod draining → ineligible
- `cpuPct ≥ 95` → ineligible (already enforced by `minHeadroomPct` in
  `placement.js:93`)
- Gossip entry stale beyond `freshnessMs` → ineligible
- `localConsumers ≥ 450` (NEW HARD GATE) → ineligible
- Membership status not `ALIVE`/`SUSPECT` → ineligible

**Phase 2 (weighted score, lower = better):**

```
score = (egressBps
       + sessions × 1000
       + channels × 5000
       + pipeCount × 200)        // NEW
       × cpuMultiplier
     - AFFINITY_BONUS × roomMateCount   // NEW (only for affinity strategy)
```

`AFFINITY_BONUS = 3000` — calibrated to override one channel's overhead but
not a CPU/bandwidth saturation differential.

**Anti-stampede** (Agent 2):

```js
// Optimistic claim-window counter — Redis INCR + 10s EXPIRE
const claimKey = `placement-claim-window:${bestNodeId}`;
const windowCount = await redis.incr(claimKey);
await redis.expire(claimKey, 10);
if (windowCount > MAX_INFLIGHT_CLAIMS /* = 8 for m5.large */) {
  // Stampede detected; re-pick excluding bestNodeId, or claim locally.
}
```

## Capacity model

Per Agent 7, binding constraint on m5.large is **per-worker producer +
consumer caps**, not ports:

- `MEDIASOUP_WORKER_MAX_PRODUCERS = 200` per worker
- `MEDIASOUP_WORKER_MAX_CONSUMERS = 800` per worker
- 2 workers default → 400 producers, 1600 consumers per pod

Saturation fraction:

```
podSaturation = max(producers / 400, consumers / 1600)
```

Published as `saturationPct` in the existing gossip payload
(`src/cluster/peerLoad.js:637`).

**Soft cap:** 70% saturation OR `cpuPct > 75` → prefer another pod.
**Hard cap:** 100% saturation → `POD_AT_CAPACITY` (existing) + 307 pickoff
via the already-built `LVS_ADMISSION_PICKOFF_307` framework.

**Pre-shard threshold:** rooms expected to have ≥ 25 peers are sharded into
a 2-pod cell at creation, not discovered via overflow.

## Redis schema

Per Agent 10, room-affinity reuses the `LeasedKVLock` over `RedisLeaseStore`
pattern (NOT dcore CRDT — the historical
`.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md` shows CRDT-mode locks are
unsuitable for mutual exclusion):

```
Key:   lvs:lock:room-owner:<roomId>
Value: { owner: '<nodeId>:room:<roomId>', expiresAt: <epochMs> }
TTL:   30_000 ms (matches DEFAULT_LEASE_TTL_MS)
```

Reuse `LUA_TRY_CLAIM`, `LUA_RENEW_IF_OWNER`, `LUA_RELEASE_IF_OWNER` from
`src/cluster/RedisLeaseStore.js:23-37` — the channel claim path's
race-resolution is already proven.

**Buddy pod storage**: lease metadata field on the channel lease (one
`HSET`), set on first overflow event:

```
HSET lvs:lock:channel-owner:<arn> buddyNodeId <selectedNodeId>
```

## Failure semantics

Per Agent 4:

| Mode | Window | Behavior |
|---|---|---|
| Graceful SIGTERM | 0ms | `releaseAll()` sweeps both channel AND room claims before drain. |
| OOM/SIGKILL | ≤ 6s (dcore DEAD detection) | dcore membership-changed event triggers room re-homing on a surviving pod. |
| Network partition (Redis lost, dcore intact) | ≤ 30s (lease TTL) | New WHIPs to dead-owner room get 503 + `Retry-After: 1`. |
| Lease lost mid-call | ≤ 10s (heartbeat) | `onLeaseLost` proactively `router.close()` to prevent split-brain RTP. |

Recording survival (Agent 4) — when `RECORDING_DEST=local`, room re-homing
risks losing the in-flight segment. Mitigation: refuse re-home with active
recording until `RECORDING_SEGMENT_SECONDS` (30s default) elapses and the
current segment is flushed. For multi-pod prod, `RECORDING_DEST=s3` is
required.

## Phase plan

| Phase | Change | Files | Effort |
|---|---|---|---|
| **1** | Set `MESH_FANOUT_FILTER_ENABLED=true` in `sfu-env-patch.yaml`. The viewer-only filter ships with a safe `fallback_all` path when membership unknown (MeshPipeManager.js:513–516). | 1 file (env) | 5min |
| **1b** | Make `_scan()` pipe initiation demand-only — remove boot-time full-mesh pairing; `ensurePipe()` becomes the sole creation path (lines 528–535). | MeshPipeManager.js | 1hr |
| **2** | **Strategy registry + room-affinity placement.** New `src/cluster/strategies/{registry,placement/load-aware,placement/room-affine}.js`. Refactor `_maybePlacementRedirect` to call `runPlacementPipeline`. Add room-owner Redis lease via second `RedisLeaseStore` instance. `releaseAll()` sweeps both. `onLeaseLost` closes the local Router. | ChannelRouter.js + new strategy files + RedisLeaseStore re-use | 4–6hr |
| **3** | **WHEP subscriber redirect.** Extend the existing `tryEmit307Pickoff` (whep.js:208) to consult room-affinity. New strategy: `whep-affinity`. Add `LVS_WHEP_AFFINITY_REDIRECT_ENABLED` flag for staged rollout. | whep.js + new strategy | 2hr |
| **4** | **Overflow buddy + soft cap.** Capacity-aware affinity: when room owner is at soft cap, lookup `buddyNodeId` from lease metadata; assign one if absent. Pre-shard at peer count ≥ 25. | ChannelRouter.js + placement.js | 3hr |
| **5** | **Strategy plugin migration.** Retire `MESH_FANOUT_FILTER_ENABLED` boolean; replace with `LVS_FANOUT_PIPELINE`. Document strategy authoring in `.agent/`. | env + docs | 1hr |

## Observability (Agent 9)

**New metrics** (closed-set labels only; `arnHash()` for any per-room
dimension):

1. `sfu_placement_decision_total{outcome}` — `room_affine|load_only|default|overflow`
2. `sfu_room_affinity_registry_size` (gauge)
3. `sfu_room_affinity_mutations_total{op}` — `set|evict|expire`
4. `sfu_pipe_fanout_producers_total{arn_hash}`
5. `sfu_pipe_fanout_consumers_actual{arn_hash}` (gauge)
6. `sfu_whip_redirect_307_total{reason}` — `room_affine|load_rebalance|admission_overflow`
7. `sfu_placement_decision_latency_seconds` (histogram, buckets `[0.001,…,0.5]`)
8. `sfu_pod_overflow_total`

**SLIs:**

| Name | Formula | Target |
|---|---|---|
| Room Colocation Rate | `room_affine / total placements` | ≥ 0.80 |
| Pipe Fan-out Efficiency | `viewer_bound opens / total opens` | ≥ 0.95 |
| Placement Decision Latency p99 | histogram_quantile | &lt; 50ms |
| Piped-Producer Orphan Rate | `orphan / piped` | &lt; 5% |

**Alerts:**

- Filter regression: fallback_all rate > 10% for 3m → page
- Colocation collapse: room_affine rate &lt; 50% for 5m → warn

## Test harness (Agent 8)

`scripts/fanout-bench.js` — Node driver that `kubectl exec`s into the
existing `wcli` pod (`Dockerfile.wcli` is the Pion-based WHIP/WHEP client).

```
scripts/
  fanout-bench.js              # the driver
  scenarios/
    hangout-6peer-cross-pod.json
    hangout-smoke.json         # CI mode, 15s
    hangout-soak.json          # EKS, full N×M
```

Scenario shape includes explicit `"pod": "sfu-N"` pinning per peer — this is
what forces cross-pod fan-out for the O(N²) measurement.

Two modes:
- `--mode smoke` — 3 peers, 15s, runs in CI against kind cluster, gated on
  "no 5xx + all consumers receiving packets"
- `--mode soak` — full N×M, runs against real EKS, asserts the SLIs

Pulls metrics from each pod's `/api/metrics` (Prometheus scrape). Does NOT
push its own metrics. Writes a JSONL timeseries + final JSON report.

Discovers pods dynamically via label selector (`app=sfu`), then pins by
discovered name within the scenario run. No hardcoded `sfu-0`/`sfu-1` in
the driver.

## Anti-patterns explicitly avoided

1. **Hub-and-spoke single broadcaster pod** (Agent 1) — creates hot-pod +
   SPOF. Cell-of-one keeps the owner pod authoritative for routing but not
   media-forwarding-only.
2. **Hierarchical tree** (Agent 1) — premature below ~200 pods.
3. **Removing the full-mesh fabric entirely** (Agent 1) — it's the correct
   spill primitive for overflow; don't delete, make it lazy.
4. **Producer migration** (Agent 3) — breaks mediasoup transport binding;
   corrupts in-flight recordings.
5. **Lexicographic strategy ordering** (Agent 2) — "affinity always wins"
   creates hot-pod problem. Use weighted sum.
6. **Pure mutex anti-stampede** (Agent 2) — serializes WHIP ingestion. Use
   optimistic INCR counters.
7. **Random overflow pod** (Agent 7) — recreates the cross-pod fan-out the
   plan fixes. Use buddy-pod with persistence.
8. **dcore CRDT lock for room ownership** (Agent 10) — local-only,
   eventually-consistent; unsuitable for mutual exclusion. Use Redis
   LeasedKVLock.
9. **Per-room raw-ARN Prometheus labels** (Agent 9) — millions-cardinality.
   Use `arnHash()` only.
10. **Boot-time env-flag soup** (Agent 5) — each strategy as a new flag
    doesn't compose. Use pipeline registry.
11. **Cross-repo placement registry** (Agent 5) — placement is internal,
    not contract. Keep LVS-only; reserve event-catalog for cross-repo
    contracts only.
12. **Multi-region within this scope** (Agent 6) — out-of-scope; keep doors
    open via `getMembers()` facade + `enableSrtp` env knob.

## Scope explicitly NOT included

- Multi-region clusters (Agent 6 — per constitution, post-parity scope only)
- Producer migration (Agent 3 — infeasible on mediasoup)
- Geographic / tier / GPU placement strategies (Agent 5 — built on the
  registry post-MVP)
- WHIP request retry/redirect-following on the client (Agent 4 — relies on
  gateway client `Retry-After: 1` behavior)

## References

- [ADR-001](./ADR-001-recording-capture-handshake.md) — Recording pipeline
  rebuild
- [ADR-002](./ADR-002-recording-profiles.md) — Channel recording profiles
  (Wave 3 extensibility model adopted here)
- [SINGLETON-SPLIT-BRAIN-2026-05-13.md](./SINGLETON-SPLIT-BRAIN-2026-05-13.md)
  — why room ownership uses LeasedKVLock, not dcore CRDT
- [CONSTITUTION.md](./CONSTITUTION.md) — IVS-parity + post-parity scope
- 10-agent audit transcripts under
  `tasks/{ae7db3fd5a9da11ed,a1998eb215c3dc6dc,a8bc47efc86cde0a9,
  a0da853539d2eb60f,a84557ffc5af3154e,a3ea9e3e8ffb1105a,a192f8db4ca1acafd,
  a756c456389de30de,af9e44f2adff4dfb8,a629831712bf5bcfd}.output`
