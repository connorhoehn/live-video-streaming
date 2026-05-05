# 4. Migration Phases

Four phases, each independently shippable and reversible. Every phase
ends with a green `scripts/validate-full-lifecycle.sh` and a
signed-off rollback plan. No phase depends on upstream changes in
`distributed-core` that have not yet merged — the upstream request
list in chapter 5 is *ambition*, not a prerequisite.

## 4.1 Phase 0 — Land the dependency (1 day)

**Status (2026-04-26): MOSTLY DONE.** Steps 1, 2, 4, 6 shipped on
`main`. Step 3 retired (no-op — Redis transport is first-party
upstream). Step 5 (`src/cluster/metrics-prom.js`) is the only
remaining item; the adapter exists (`27709e0`) but doesn't
yet bridge the kernel's `MetricsRegistry` events to our existing
`dcore_*` metric exporters — that wiring lands in phase 1
alongside the membership swap, since the source-of-truth shift
happens at the same time. The kernel ships **off by default**
(`COORDINATION_KERNEL=off`) per the "land but don't activate"
semantic.

**Goal.** `distributed-core` is importable from this project; the
kernel boots on every pod when the flag is on; nothing uses it yet.

### Steps
1. **DONE (`d327eae`, 2026-04-26).** Installed via local `file:` link
   (`npm install file:/Users/dev/Sandbox/distributed-core`) since
   upstream npm publish is gated on maintainer credentials and not
   yet shipped. The publish-watcher routine
   (`trig_01Vq3MfixgGfqiJMv53VsGuf`) tracks for the eventual
   publish and produces a swap-file:-for-^x.y.z patch when it lands.
2. **DONE (`27709e0`).** `src/cluster/kernel.js` exists. ~30 lines now
   that the facade exists:

   ```js
   const { Cluster, HashPlacement } = require('distributed-core');
   module.exports = async function buildKernel(config) {
     const pubsubType = config.pubsubType || 'memory';
     const pubsub = pubsubType === 'redis'
       ? { type: 'redis', url: config.redisUrl }
       : { type: 'memory' };  // gossip-native, no Redis dependency
     return Cluster.create({
       nodeId: config.nodeId,
       topic: 'live-video:cluster',
       pubsub,
       registry: { type: 'memory' },         // → wal at phase 4
       placement: new HashPlacement(),       // override the LocalPlacement default
       // failureDetection {1s, 6s, activeProbing} are the upstream defaults
       // autoReclaim {500ms jitter} is default-on
       metrics: config.metricsRegistry,      // src/observability/cluster-metrics adapter
       logger: config.logger,
     });
   };
   ```

   As of 2026-05-05, PubSub defaults to `memory` (gossip-native).
   Redis is no longer required for cluster coordination. Set
   `CLUSTER_PUBSUB=redis` to revert. Redis remains only for
   app-layer data (ChannelStore, chat, recordings, rate limiter).
3. **RETIRED.** `src/cluster/pubsub-redis.js` is no longer needed.
   Cluster PubSub now defaults to `{ type: 'memory' }` (gossip-native
   fanout via TCP transport). Redis PubSub is available as fallback
   via `CLUSTER_PUBSUB=redis` but is no longer the default.
   `RedisMeshState.duplicateForPubSub()` from TD-4 stays for
   direct-Redis subscribe paths (chat, taps).
4. **DONE (`27709e0`).** `src/app.js` boots the kernel after
   coordination façade init when `flags.COORDINATION_KERNEL` is
   true. Failures are warned but do NOT block startup. Stop hook
   tears down the kernel after `gracefulShutdown` drain, before
   mediasoup teardown. No other code reads from `deps.kernel` yet.
5. **PARTIAL (`<earlier>`).** `src/cluster/metrics-prom.js` exists as
   a `PromMetricsRegistry` adapter (Counter/Gauge/Histogram + label
   mangling + getSnapshot). Phase 1 wires it: kernel events drive
   the existing `dcore_*` metrics defined in
   `src/observability/cluster-metrics.js`.
6. **DONE (`d327eae`).** `test/cluster-kernel-smoke.test.js` runs
   three in-process `Cluster.create()` instances on the in-memory
   transport, verifies all three see 3 members, asserts
   `member-joined` fires twice on each, and exercises entity
   propagation A → B and C via the sync adapter. **3/3 passing.**

### Definition of done
- Three pods in Tilt show each other as ALIVE in a new (hidden) admin
  `/api/cluster/debug` endpoint.
- `prom-client` exposes the new `dcore_*` metrics.
- No user-visible change.

### Rollback
Remove the kernel startup call. The dependency can stay installed;
it's dormant.

---

## 4.2 Phase 1 — Replace node registry (2–3 days)

**Goal.** Retire `node:<nodeId>` Redis HASH. `/api/endpoints`,
`/api/proxy/:nodeId/*`, and the dashboard Nodes tab all read from
`ClusterManager`.

### Steps
1. Update `src/api/endpoints.js` to read from
   `cluster.getMembers()`.
2. Update `src/api/proxy.js` the same way.
3. Remove the 5s heartbeat loop in `src/app.js` that writes
   `node:<nodeId>`.
4. Remove `updateNodeStatus` / `getActiveNodes` /
   `cleanupStaleNodePipes` from `redis-mesh-state.js`. Pipe cleanup
   temporarily stays best-effort (empty-handler).
5. Admin UI Nodes tab picks up the new `ALIVE|SUSPECT|DEAD` badge
   colors from the `X-Cluster-Status` response header on
   `/api/endpoints`.

### Definition of done
- `validate-full-lifecycle.sh` green.
- Killing a pod makes it SUSPECT within 3s, DEAD within 6s.
- The ghost-node scenario (sfu-4/5/6) cannot be reproduced — a
  scaled-down pod drops out of the node list within 6s.

### Rollback
Revert to `getActiveNodes()`. Leave the kernel running (still dormant
for other features).

### Risk
`/api/endpoints` behavior changes subtly — the browser may see a pod
leave 5× faster than before. Mitigation: tune FailureDetector timings
with an env var so ops can dial back during incidents.

---

## 4.3 Phase 2 — Replace channel ownership (4–5 days)

**Goal.** Retire `channel:owner:<arn>`. `ResourceRouter` handles
ownership; `AutoReclaimPolicy` auto-recovers dead-pod channels.

### Steps
1. Add a `router.claim(arn)` call to WHIP POST
   (`src/api/channels/whip.js`). Claim failure → 307 to
   `router.route(arn)`.
2. Same for WHEP POST (claim is read-only via `route()`; no write).
3. Delete `src/services/channelOwnership.js` and its consumers.
4. Wire `router.on('resource:orphaned', ...)` in
   `src/mesh/MeshPipeManager.js` — when a channel's owner dies, tear
   down the pipes for it (replaces today's `cleanupStaleNodePipes`).
5. Wire `AutoReclaimPolicy` with 500ms jitter. Use
   `LeastLoadedPlacement` as the reclaim strategy so reclaim doesn't
   thundering-herd the "closest" pod.
6. Placement for *new* channels: start with `LocalPlacement` (today's
   behaviour) behind a feature flag. Flip to `HashPlacement` in phase 3
   after soak.

### Definition of done
- `validate-full-lifecycle.sh` green.
- Kill the owning pod mid-stream → a new WHIP within 10s succeeds on
  a different pod.
- No 307-redirect loops (verified by a new test that kills the target
  pod between claim and probe).

### Rollback
Feature flag `COORDINATION_V2=off`. Old `channelOwnership.js` stays in
git history; reverted via a single revert commit. Rollback time: 1
deploy.

### Risk
Split-brain. Two pods can claim the same ARN briefly during a
partition. Mitigation in chapter 5 (fencing tokens upstream) and
chapter 6 (app-level mitigation: stream-key + monotonic `claimEpoch`
check on WHIP).

---

## 4.4 Phase 3 — Placement, leader-elected singletons, automatic cleanup (1 week)

**Goal.** Exercise the parts of `distributed-core` that
*add capabilities* rather than replacing existing ones.

### Steps
1. Flip placement to `HashPlacement` — new channels deterministically
   land on a single pod based on ARN hash. First WHIP on the wrong pod
   gets 307'd without touching the registry.
2. Stand up leader-elected singletons:
   - `src/workers/metrics-aggregator.js` — one-pod-at-a-time cluster
     rollup.
   - `src/workers/recording-gc.js` — hourly orphan sweep.
   - `src/workers/cleanup-scheduler.js` — fires `cluster.reconcile()`
     nightly.
   Each uses `ClusterLeaderElection` with a distinct group ID.
3. Automate the "Prune" button: `FailureDetectorBridge` now drives
   cleanup on every `node-failed`. Keep the button as a manual
   reconcile-now.
4. Add a first real distributed lock: key-rotation
   (`src/api/channels/rotateKey.js`) wraps the rotation under a
   `DistributedLock('rotate:' + arn, 10_000)` to prevent concurrent
   rotations.

### Definition of done
- `/metrics` shows cluster-wide rollups on exactly one pod at a time
  (grep `dcore_election_leader`).
- Killing the leader pod → another pod picks up within lease TTL (15s
  default, tuneable).
- Hourly GC log entries appear on exactly one pod per hour.

### Rollback
Per-feature flags. Each worker can be disabled via env var without
rolling back the whole phase.

### Risk
Two pods briefly leader during a leader-pod crash (within the lease
TTL). Mitigation: workers must be idempotent. Document this in each
worker's header.

---

## 4.5 Phase 4 — Durable state & recording storage (ambitious, 1–2 weeks)

**Goal.** Swap `EntityRegistry` from `InMemory` to `WAL` so ownership
survives full-cluster restarts. Move recordings to S3-compatible
object storage so the "stamped pod is dead" failure mode disappears.

### Steps
1. Switch `kernel.js` to `EntityRegistryFactory.createWAL()` with a
   persistent volume mount at `/var/lib/dcore/entity.wal`.
2. Add `src/recording/S3Store.js` — MinIO-compatible PUT on flush,
   signed GETs for playback. `recordings:<arn>` stores the S3 key, not
   a pod-local path.
3. Deprecate the `findRecordingOwner` 307 path. GET
   `/api/recordings/*` redirects to a signed S3 URL.
4. Remove the emptyDir in `k8s/sfu.yaml` — `/tmp/recordings` is now
   truly ephemeral buffer space only, sized for the longest expected
   S3 upload lag.

### Definition of done
- Bounce the entire StatefulSet → ownership of active ARNs is
  recovered from WAL on startup.
- Pod-delete while a recording is playing → playback continues
  because the URL is S3-signed, not pod-local.

### Rollback
Keep emptyDir mount until phase 4 has soaked for at least a week.

### Risk
WAL compaction has its own pathologies (disk full, checkpoint-versus-
sync races). Mitigate by adopting distributed-core's default
compaction cadence and monitoring `dcore.wal.size_bytes`.

---

## 4.6 Feature-flag matrix

Each phase ships behind an env var so rollback is always one pod
restart away:

| Env var | Default at phase | Controls |
|---|---|---|
| `COORDINATION_KERNEL=on` | phase 0 | Whether to boot the kernel at all |
| `CLUSTER_PUBSUB=memory` | phase 0 | PubSub backend: `memory` (gossip-native) or `redis` |
| `COORDINATION_MEMBERSHIP=on` | phase 1 | Use cluster for `/api/endpoints` |
| `COORDINATION_OWNERSHIP=on` | phase 2 | Use router for channel ownership |
| `COORDINATION_PLACEMENT=hash` | phase 3 | `local` / `hash` / `least-loaded` |
| `COORDINATION_WORKERS=on` | phase 3 | Run leader-elected workers |
| `COORDINATION_WAL=on` | phase 4 | WAL registry instead of InMemory |
| `COORDINATION_RECORDINGS_S3=on` | phase 4 | S3 store |

## 4.7 Total effort estimate

- Phase 0: 1 day (one engineer)
- Phase 1: 2–3 days
- Phase 2: 4–5 days (this is the risk-bearing phase)
- Phase 3: 5–7 days
- Phase 4: 7–12 days

**End-to-end: ~4 weeks of focused work**, plus soak between phases.

---

Next: [upstream requests to `distributed-core`](05-upstream-requests.md).
