# 3. Integration Architecture

This chapter describes the target shape after integration: which
`distributed-core` primitive replaces which current code path, which
Redis keys stay and which are retired, and what new capabilities we
unlock.

## 3.1 The layer separation

We draw a bright line:

- **`distributed-core` owns:** ownership, membership, failure detection,
  orphan reclamation, distributed locks, leader election, placement.
- **Redis owns:** durable metadata (`channel:<arn>`,
  `streamkey:<key>`, `recordings:<arn>`) and the PubSub transport
  that backs `EntityRegistrySyncAdapter`.

Redis is the *transport* for `distributed-core` as well as the
*persistence* for channel data. The same connection pool serves both.

## 3.2 Topology

```
┌─────────────────────────────────────────────────────────────┐
│ sfu-0 pod                                                   │
│                                                             │
│  ┌─ Cluster kernel (distributed-core) ────────────────────┐ │
│  │ ClusterManager ← FailureDetector (1s heartbeat, 6s     │ │
│  │                                   DEAD, active probe)  │ │
│  │ EntityRegistry (CRDT)    ◀── EntityRegistrySyncAdapter │ │
│  │ ResourceRouter(HashPlacement)    ↕                     │ │
│  │ AutoReclaimPolicy (500ms jitter)                       │ │
│  │ ClusterLeaderElection (per-group)                      │ │
│  │ DistributedLock                                        │ │
│  └────────────────────────┬─────────────────────────────┬─┘ │
│                           │                             │   │
│  ┌─ PubSubManager ────────┘  ┌─ MetricsRegistry ────────┘   │
│  │ wraps existing Redis                                     │
│  │ PUBSUB channel                                           │
│  └──────────────────────────────────────────────────────────┘
│                           │
│                           ▼
│                   ┌───────────────┐      ┌─────────────────┐
│                   │  Redis        │◀────▶│  sfu-1 / sfu-2  │
│                   │               │      │  (same kernel)  │
│                   │  channel:*    │      └─────────────────┘
│                   │  streamkey:*  │
│                   │  recordings:* │
│                   └───────────────┘
└─────────────────────────────────────────────────────────────┘
```

Each pod runs the full kernel. All pods share a single Redis for both
PubSub transport (via a custom `PubSubManager` implementation wrapping
`redis.duplicate()`) and durable metadata.

## 3.3 Primitive-by-primitive mapping

### 3.3.1 Channel ownership → `ResourceRouter` + `EntityRegistry`

**Today.** `channel:owner:<arn>` Redis STRING with TTL
(`src/services/channelOwnership.js`).

**Target.** A `ResourceRouter` keyed on ARN. Resources are claimed
on WHIP POST via `router.claim(arn)`. `router.route(arn)` gives the
owning pod for 307 routing. `router.transfer(arn, targetNodeId)` lets
operators drain a pod cleanly.

**Placement.** Default to `HashPlacement` (consistent hash). New
channels land deterministically. This removes the "first-writer-wins"
behaviour — a WHIP request arriving at pod-A for an ARN that hashes to
pod-B will 307 to pod-B before the claim is even attempted.

**Failure recovery.** When pod-A dies, `FailureDetector` emits
`node-failed` within ~6s. `FailureDetectorBridge` releases all
`EntityRegistry` entries owned by pod-A. `ResourceRouter` emits
`resource:orphaned` for each. `AutoReclaimPolicy` (500ms jittered)
re-claims via the placement strategy. Total: ~6.5s median.

**Retired Redis keys.** `channel:owner:<arn>`.

**Code touched.** `src/api/channels/whip.js`,
`src/api/channels/whep.js`, `src/services/channelOwnership.js` (file
deleted).

### 3.3.2 Node registry → `ClusterManager` + `FailureDetector`

**Today.** `node:<nodeId>` HASH with 5s heartbeat +
`lastSeen < 30s` filter (`src/services/redis-mesh-state.js`).

**Target.** `ClusterManager` with `FailureDetector`. Heartbeat
every 1s. Active ping/pong after 2s silence. SUSPECT at 3s, DEAD at 6s.
`member-joined` / `member-left` / `member-updated` events drive the
rest of the kernel.

The `/api/endpoints` endpoint becomes a thin adapter over
`cluster.getMembers()` — no more Redis scan, no more lastSeen math.

**Retired Redis keys.** `node:<nodeId>`.

**Code touched.** `src/app.js` (remove the 5s heartbeat loop),
`src/api/endpoints.js`, `src/api/proxy.js`,
`src/services/redis-mesh-state.js` (most of the file deleted).

### 3.3.3 Mesh / pipe producers → `EntityRegistry` entries + existing HTTP

**Today.** `pipe:<src>:<dst>` and `producer:<origId>:<target>`
Redis HASHes, managed by `MeshPipeManager`.

**Target.** Two options. We recommend **hybrid**:

- *Pipe transport registry* (`pipe:<src>:<dst>`) moves into
  `EntityRegistry` as entries with type `pipe-transport`. This gets
  automatic cleanup on node-failed.
- *Piped producer registry* (`producer:<origId>:<target>`) **stays on
  Redis**. Producer metadata is high-churn and not worth the CRDT merge
  overhead. But we add a subscription: when a
  `ResourceRouter` orphan event fires for a pipe-transport entry,
  `MeshPipeManager` walks its piped producers and tears them down.

The "lower-id initiates" rule stays. It's orthogonal to the primitive
layer.

**Retired Redis keys.** `pipe:<src>:<dst>`.

**Code touched.** `src/mesh/MeshPipeManager.js`
(listens to `router` events instead of `redisMesh`),
`src/services/redis-mesh-state.js` (pipe-related methods deleted;
producer methods remain).

### 3.3.4 Recording ownership → `ResourceRouter.route()`

**Today.** Recording list entries stamp `nodeId`; `findRecordingOwner`
scans and 307s to the stamped pod.

**Target.** Recordings still live in Redis (list per ARN, unchanged).
But the stamped `nodeId` is cross-checked with `router.route(arn)`
at read time. If the stamped pod is DEAD but the ARN now has a new
owner, fall through to the new owner — which, because the emptyDir is
lost on pod death anyway, will return 404. That's a better failure mode
than redirecting to a DNS-valid-but-dead hostname.

**Longer term.** Phase 4 proposes moving recordings to S3-compatible
object storage, at which point the stamp becomes unnecessary.

**Retired Redis keys.** None (structure unchanged, semantics
refined).

**Code touched.** `src/handlers/api/index.js` (findRecordingOwner →
a router-aware lookup).

### 3.3.5 Cleanup → `FailureDetectorBridge` + `AutoReclaimPolicy`

**Today.** Admin UI "Prune now" manually drops stale Redis entries.

**Target.** `FailureDetectorBridge` wires the failure detector to the
registry. On `node-failed`:

1. All `EntityRegistry` entries owned by the dead node are released.
2. `ResourceRouter` emits `resource:orphaned`.
3. `AutoReclaimPolicy` re-places.
4. Application listeners (in `src/mesh/MeshPipeManager.js` and a new
   `src/recording/CleanupBridge.js`) do ffmpeg SIGKILL, pipe teardown,
   local-FS cleanup.

The Prune button stays, but becomes a "reconcile now" — it forces a
sync instead of doing cleanup by hand. For visibility, not necessity.

**Retired code.** `src/api/admin/cleanup.js` becomes a thin wrapper
around `cluster.reconcile()`.

### 3.3.6 Leader-elected singletons → `ClusterLeaderElection` (net-new)

None of these exist today:

- **Metrics aggregator.** A single pod scrapes per-pod health, rolls up
  cluster-wide gauges, and exports on `/metrics` for Prometheus. Today
  every pod's `/metrics` is independent.
- **Thumbnail GC.** Orphan thumbnails on Redis accumulate from deleted
  channels. A single pod sweeps hourly.
- **Recording re-indexer.** Catch-up job that scans emptyDirs and
  reconstructs `recordings:<arn>` after a mass-restart.
- **Cleanup scheduler.** Replaces the admin button for
  deterministic nightly runs.

Each is an `election.on('elected', () => startWork())` plus a
`election.on('deposed', () => stopWork())`. Deposition is triggered by
a renewal failure (default 5s renew, 15s TTL).

### 3.3.7 Distributed locks → `DistributedLock` (net-new)

Short-lived locks for "only one pod runs this now," such as

- key rotation (prevent two rotations racing),
- channel deletion (prevent the delete-while-publish race we already
  patch around),
- mesh bootstrap on a cold cluster.

## 3.4 What remains on Redis post-migration

- `channel:<arn>` HASH — durable channel metadata.
- `streamkey:<key>` STRING — reverse lookup for RTMP ingest.
- `recordings:<arn>` LIST — recording catalogue.
- `producer:<origId>:<target>` HASH — piped-producer index (hot path).
- PubSub channels used by `EntityRegistrySyncAdapter` and
  `EventBus`.

Everything else moves.

## 3.5 Observability

Each primitive in `distributed-core` accepts an optional
`MetricsRegistry`. We wire one up, bridge to `prom-client`, and surface
new gauges/counters:

- `dcore.entity.count` — entities owned locally
- `dcore.router.claim.latency_ms` — histogram
- `dcore.router.orphaned.total` — counter
- `dcore.lock.hold.gauge` — held locks
- `dcore.lock.expired.total` — unclean releases
- `dcore.failure.node.status{node}` — gauge (0=dead, 1=suspect, 2=alive)
- `dcore.election.leader{group}` — gauge (1 on the leader)

These land in the existing `/metrics` endpoint with a `dcore_` prefix.
The dashboard Nodes tab can light up a "cluster" badge per pod showing
`ALIVE|SUSPECT|DEAD`.

## 3.6 The size of the thing

Rough estimates:

| Area | Lines added | Lines removed |
|---|---|---|
| `src/cluster/kernel.js` (new factory/wiring) | +150 | 0 |
| `src/cluster/pubsub-redis.js` (new `PubSubManager` impl) | +180 | 0 |
| `src/services/channelOwnership.js` → `ResourceRouter` wrapper | +50 | -120 |
| `src/services/redis-mesh-state.js` | +20 | -280 |
| `src/api/endpoints.js` | +10 | -40 |
| `src/api/admin/cleanup.js` | +30 | -120 |
| `src/mesh/MeshPipeManager.js` | +40 | -20 |
| `src/recording/CleanupBridge.js` (new) | +80 | 0 |
| `src/app.js` wiring | +30 | -40 |
| Tests | +500 | -0 |

Order of magnitude: +1,100 / -620. Net +480 lines, dominated by tests.
Source file count goes *down* by 2 (`channelOwnership.js` and
`redis-mesh-state.js`'s larger half disappear).

---

Next: [migration phases](04-migration-phases.md).
