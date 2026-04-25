# Migration Readiness Gap Analysis

**What this is.** A list of gaps in **this project** (`live-video-streaming`)
that must be closed before, or during, the migration to
`distributed-core`. Written from the perspective of "given the target
architecture in [`03-integration-architecture.md`](03-integration-architecture.md),
what does our codebase lack today that lets that architecture land
cleanly?"

**What this is not.** Gaps in `distributed-core`. Those live in
[`05-upstream-requests.md`](05-upstream-requests.md).

**Audience.** Engineers planning the migration. Each gap has a
proposed fix sized in days, with the phase from chapter 4 it gates.

---

## At a glance

| # | Gap | Severity | Days | Gates phase |
|---|---|---|---|---|
| 1 | No coordination abstraction layer | blocker | 2 | 0–1 |
| 2 | WHIP/WHEP claim path is hard-wired to Redis | blocker | 2 | 2 |
| 3 | No graceful drain on pod shutdown | strong | 1 | 1 |
| 4 | Redis client cannot be shared for PubSub | blocker | 0.5 | 0 |
| 5 | No fencing / claim-epoch in app writes | strong | 1 | 2 |
| 6 | Health/heartbeat doesn't reflect mediasoup readiness | strong | 0.5 | 1 |
| 7 | Recordings pinned to pod-local emptyDir | strong | 5 | 4 |
| 8 | Workers/cron logic is unwritten and not designed idempotent | strong | 2 | 3 |
| 9 | Multi-pod test scenarios missing | strong | 2 | gating each phase |
| 10 | No cluster-state metrics | nice | 1 | 1 |
| 11 | Feature-flag plumbing is ad-hoc | nice | 0.5 | each phase |
| 12 | No TypeScript toolchain | nice | varies | optional |
| 13 | Mesh "lower-id initiates" overlaps with router events | watch | 0.5 | 2 |
| 14 | Docker build untested with `distributed-core` | nice | 0.5 | 0 |

**Total**: ~18 engineer-days of pre-migration work, of which ~6 days are
strict blockers for phase 0–2.

---

## 1. No coordination abstraction layer — **blocker**

### What
Redis is consumed directly from at least nine call sites, with no
seam:

- `src/services/channelOwnership.js` (claim/refresh/release)
- `src/services/redis-mesh-state.js` (node registry, pipes, producers)
- `src/services/channelStore.js` (channel metadata, stream keys)
- `src/api/admin/cleanup.js` (manual prune)
- `src/api/endpoints.js` (pod discovery)
- `src/api/proxy.js` (pod routing)
- `src/recording/RecordingManager.js` (recording stamps)
- `src/handlers/api/index.js` (recording owner lookup)
- `src/mesh/MeshPipeManager.js` (pipe lifecycle)

Each one calls `redisMesh.client.set/get/hSet/keys`. Replacing the
backend means touching all nine.

### Why this blocks
Phase 1 (replace node registry) needs `cluster.getMembers()` to
substitute for `redisMesh.getActiveNodes()`. There's no central place
to swap that behind a feature flag — every caller imports
`redisMesh` directly.

### Fix
Introduce `src/cluster/coordination.js` as a façade. Every existing
caller goes through it. Initially it delegates straight to Redis;
phase 1 swaps the implementation behind the same interface.

```js
// src/cluster/coordination.js
exports.getMembers = () => deps.redisMesh.getActiveNodes();
exports.claimChannel = (arn) => deps.channelOwnership.claim(arn);
exports.routeChannel = (arn) => deps.channelOwnership.resolve(arn);
exports.releaseChannel = (arn) => deps.channelOwnership.release(arn);
// ...etc
```

That's ~150 lines of pass-throughs, but it gives us one file to swap.

### Effort
2 days (write façade + migrate all call sites + test no behavior
change).

### Gates
Phase 0 (kernel boots) and phase 1 (membership replacement).

---

## 2. WHIP/WHEP claim path is hard-wired to Redis ownership — **blocker**

### What
- `src/api/channels/whip.js` and `src/api/channels/whep.js` directly
  invoke `channelOwnership.claim/resolve` and assume Redis-shaped
  return values (`{ nodeId, ttl }`).
- Error handling in those handlers ("if not owner, return 307 to
  X") is shaped around the specific failure mode of
  `channelOwnership.resolve()` returning null.

### Why this blocks
Phase 2 (`ResourceRouter`) returns different shapes (`RouteTarget
{nodeId, address, port}` vs. just `nodeId`), throws on
`claim()` collision instead of returning null, and emits events the
handlers should subscribe to. Today's handlers are written as if
Redis is the only possible backend.

### Fix
Refactor the WHIP/WHEP path to use the façade from gap §1. Returns
become `{ owner, route }` regardless of backend. Handlers throw a
specific `ChannelOwnershipError` that maps to 307 or 503 at the HTTP
layer. No business logic in the handler is allowed to depend on
backend internals.

### Effort
2 days.

### Gates
Phase 2.

---

## 3. No graceful drain on pod shutdown — **strong**

### What
Pod shutdown today (`SIGTERM` → `node --signal SIGINT` → process
exit) does not:
- explicitly release `channel:owner:<arn>` claims,
- explicitly close pipe transports on peers,
- explicitly notify the dashboard that this pod is leaving.

The cluster discovers the pod is gone via TTL expiry (~30s for
ownership, 30s for node registry).

### Why this blocks
With distributed-core, a pod that exits without calling
`router.release()` will be detected as DEAD via `FailureDetector`
(~6s) and its resources auto-reclaimed. That's *better*, but during a
**rolling restart** of the StatefulSet (e.g. `kubectl rollout
restart`), every pod will be flagged DEAD in turn — causing
unnecessary rebalancing and orphan-reclaim churn for routine deploys.

### Fix
Add a `src/cluster/lifecycle.js` shutdown hook:
1. On `SIGTERM`, set status to `LEAVING` in cluster (a state
   `distributed-core` already exposes via `NodeStatus`).
2. Stop accepting new WHIP/WHEP requests (return 503 + Retry-After).
3. Wait `drainTimeoutMs` for active recordings to finish, or
   `router.transferAll(targetCandidates)` to migrate ownership
   gracefully.
4. Then exit.

Kubernetes already gives a 30s grace period (`terminationGracePeriodSeconds`).

### Effort
1 day.

### Gates
Phase 1 (ideally) — without it, every rolling deploy looks like a
mass failure to the new failure detector.

---

## 4. Redis client cannot be shared between command and pubsub — **blocker**

### What
`src/services/redis-mesh-state.js` (lines 6–44) creates a single
`redis@5` client and exposes it as `this.client`. Every consumer
uses the same client.

### Why this blocks
The Redis protocol forbids a `SUBSCRIBE`d connection from issuing
other commands. `distributed-core` (or any PubSub adapter we write
in phase 0) needs a *separate* connection just for pubsub.

### Fix
Refactor `RedisMeshState` to expose a `getClient()` method that
returns the command client plus a `duplicateForPubSub()` method that
returns a fresh subscriber. The kernel's `RedisPubSubManager` (new in
phase 0) calls `duplicateForPubSub()`.

```js
class RedisMeshState {
  duplicateForPubSub() {
    return this.client.duplicate();   // creates a new connection
  }
}
```

### Effort
0.5 days.

### Gates
Phase 0.

---

## 5. No fencing / claim-epoch in app writes — **strong**

### What
Today, when a pod accepts a WHIP POST, it writes:
- producer state into mediasoup,
- `channel:owner:<arn>` in Redis,
- recording metadata via `RecordingManager`,
- mesh fan-out via `MeshPipeManager`.

None of these writes carry a *version* or *claim epoch*. Two pods
that race to claim ownership both produce coherent local state.

### Why this blocks
Even after phase 2 lands distributed-core's `ResourceRouter`,
**split-brain is possible** during partition (see chapter 6). Without
a fencing concept, both halves of the partition produce divergent
recordings and pipe topology. After healing, there's no way to
reconcile.

### Fix
Mid-term (until upstream §1 in `05-upstream-requests.md` lands): add
an app-level epoch.

1. On every successful claim, generate a `claimEpoch` (monotonic,
   stored in Redis as `INCR channel:epoch:<arn>`).
2. Stamp the epoch on the producer object, the recording entry, and
   the `pipe:` registry entry.
3. On read (recording lookup, mesh handshake), compare epochs;
   higher wins.
4. On the dashboard, surface `dcore_router_duplicate_claim_total`
   for visibility.

Long-term: replace with the upstream fencing token when it ships.

### Effort
1 day for the app-level epoch; replacement to upstream tokens later
is ~0.5 day.

### Gates
Phase 2.

---

## 6. Health/heartbeat doesn't reflect mediasoup readiness — **strong**

### What
`/api/health` returns a HTTP 200 if the Express app is reachable.
The only deeper check is connection counts. There's no test that
mediasoup workers are alive and responsive.

The recent zombie-ffmpeg incident showed why this matters: a pod
with a wedged event loop kept reporting healthy on the API while
real work was failing.

### Why this blocks
`distributed-core`'s `FailureDetector` heartbeat is also "process is
alive" by default. If we adopt it without strengthening readiness,
we re-create the same blind spot, but with a 6s detection window —
which isn't going to help when the pod is still answering pings.

### Fix
Two-part:

1. **Liveness for distributed-core heartbeats.** Wire the heartbeat
   payload to include a `mediasoupOk: boolean` flag set to true only
   if `worker.getDump()` succeeded within the last 5s.
2. **Kubernetes liveness probe upgrade.** `/api/health` should run a
   real `worker.getDump()` and return 503 if it fails.
   Kubernetes will then kill the pod, which is the most reliable
   recovery path for a wedged event loop.

### Effort
0.5 days.

### Gates
Phase 1.

---

## 7. Recordings pinned to pod-local emptyDir — **strong**

### What
Recordings are written to `/tmp/recordings` (emptyDir, see
`k8s/sfu.yaml`). The recording entry stamps `nodeId` and downloads
307 to that pod (`src/handlers/api/index.js:55-75`).

### Why this blocks
- Stamped pod dies → 307 to a dead hostname → 404.
- Even with distributed-core auto-reclaiming the channel, the *file*
  is still on the dead pod's deleted volume.

This is not strictly a phase 2 blocker (phase 2 is ownership, not
recordings), but it **dilutes the value** of the migration: we can
recover channels but not their recordings.

### Fix
Phase 4 in the migration plan: move recordings to S3-compatible
object storage. `recordings:<arn>` stores the S3 key, not a pod
path. Playback URLs are signed S3 URLs.

Bridge work needed before phase 4:
- Pick an object store (MinIO in-cluster vs. cloud S3).
- Add `src/recording/S3Store.js` — async upload-on-flush.
- Migrate existing emptyDir recordings as part of the cutover (or
  declare them best-effort and skip migration).

### Effort
5 days for the storage swap + integration tests.

### Gates
Phase 4.

---

## 8. No leader-elected workers today; idempotency unverified — **strong**

### What
Phase 3 introduces leader-elected singletons:
- metrics aggregator
- thumbnail GC
- recording re-indexer
- nightly cleanup scheduler

None exist today. There's no precedent in this codebase for "exactly
one pod runs this at a time."

### Why this blocks
`ClusterLeaderElection` can briefly elect two leaders during a
leader-pod crash (lease TTL window). Workers must be **idempotent
and tolerant of overlap**. Without that discipline, double-execution
will cause real bugs (double-decremented gauges, double-deleted
files).

### Fix
Before phase 3, write a `src/workers/README.md` that codifies:
- Every worker uses `INCR/EXPIRE` semantics for state changes, not
  `SET`.
- Every worker checkpoints progress so a re-execution from any
  point is safe.
- Every worker exposes a `dryRun` mode for the cleanup scheduler
  to test in CI.
- Every worker logs `leader-elected{group,nodeId,epoch}` and
  `leader-deposed{group,reason}` at info level.

Then write the four workers under that contract.

### Effort
2 days for the contract + first worker (metrics aggregator). Each
subsequent worker is ~0.5 day.

### Gates
Phase 3.

---

## 9. Multi-pod test scenarios missing — **strong**

### What
- `scripts/validate-full-lifecycle.sh` is the only multi-pod test;
  it exercises the happy path (publish → mesh → consume → record)
  with stable pods.
- No tests for:
  - kill-owner-mid-stream
  - partition-then-heal
  - scale-up-during-load
  - rolling restart while publishing

### Why this blocks
Each migration phase claims faster recovery, automatic cleanup, and
graceful failover. We have no way to *measure* that without scenarios
that produce the failure modes.

### Fix
Three new scripts under `scripts/`:

1. `validate-pod-kill.sh` — start a publisher, kill the owner pod,
   measure time-to-recovery. Phase 1 sets the baseline; phase 2 is
   expected to halve it.
2. `validate-partition.sh` — uses `iptables` (or Tilt's network
   chaos) to partition the cluster, write to both halves, heal,
   verify outcomes via a reconciliation report.
3. `validate-rolling-restart.sh` — `kubectl rollout restart` while
   publishing, measure end-to-end stream survival.

### Effort
2 days.

### Gates
Each phase needs at least script 1; phase 2 needs all three.

---

## 10. No cluster-state metrics — **nice**

### What
`prom-client` is wired in `src/observability/metrics.js`, but there
is no metric for cluster state itself. We don't know how many pods
the cluster thinks it has, or how owner counts compare to known
channels.

### Why this blocks
Without a baseline, we can't detect regressions in coordination
behavior introduced by the migration. The first time a phase causes
flapping leadership or split ownership, we want a Prometheus alert,
not a forum post.

### Fix
Add `src/observability/cluster-metrics.js`:
- `dcore_cluster_size` (gauge)
- `dcore_router_owned_locally` (gauge)
- `dcore_router_orphaned_total` (counter)
- `dcore_lock_held_locally` (gauge)
- `dcore_election_leader{group}` (gauge, 1 if leader)
- `dcore_failure_node_status{node}` (gauge)

Wire each metric via the `MetricsRegistry` interface that
`distributed-core` accepts in every primitive's constructor.

### Effort
1 day.

### Gates
Phase 1 (so phase 2's claims about recovery time are measurable).

---

## 11. Feature-flag plumbing is ad-hoc — **nice**

### What
Today: `process.env.SOMETHING === 'true'` checks scattered through
the code. No central registry, no per-pod overrides, no hot reload.

### Why this blocks
The migration plan in chapter 4 gates each phase behind a feature
flag. A simple env-var check works for phase 0–1 but gets awkward
when phase 3 has 4 independent worker flags.

### Fix
Add `src/config/flags.js`:

```js
module.exports = {
  COORDINATION_KERNEL: env('COORDINATION_KERNEL', 'on'),
  COORDINATION_OWNERSHIP: env('COORDINATION_OWNERSHIP', 'off'),
  // ...
};
```

Plus a `/api/admin/flags` endpoint to inspect runtime values per pod
(read-only at first; hot reload is a phase 3+ luxury).

### Effort
0.5 days.

### Gates
Each phase.

---

## 12. No TypeScript toolchain in this project — **nice**

### What
`distributed-core` is TypeScript and ships `.d.ts`. This project is
plain JavaScript (`package.json` has no TS deps).

### Why this blocks
Consumers of `distributed-core` from JS lose IDE autocomplete and
type checking. Every breaking API change becomes a runtime error.

### Fix
Three options, listed cheapest-first:

1. **Status quo** — JS + `@ts-check` headers in the kernel adapter
   files. Pulls types in for the boundary code only. ~half-day to
   set up `jsconfig.json`.
2. **Gradual TS adoption** — convert `src/cluster/*.js` to `.ts`,
   add a `tsc` build step, leave the rest as-is. ~3 days.
3. **Full TS migration** — rewrite the codebase in TS. Out of scope
   here; ~2-3 weeks.

We recommend option 1 for migration; option 2 if the team has TS
appetite.

### Effort
0.5–3 days depending on choice.

### Gates
Optional; phase 0 works without it.

---

## 13. Mesh "lower-id initiates" overlaps with router events — **watch**

### What
`MeshPipeManager._scan()` (line 109) hardcodes that the lower-id
node initiates pipe handshakes. This is independent of
`distributed-core`. After phase 2, the router also emits
`resource:orphaned` and `resource:claimed` events that the mesh
manager subscribes to.

### Why this matters
Risk of double-handshake: the lower-id rule and the
`resource:claimed` listener might both initiate, causing duplicate
pipe transports.

### Fix
Make the listener idempotent (check `inflight` Map first) and add a
test that exercises both code paths simultaneously.

### Effort
0.5 days.

### Gates
Phase 2.

---

## 14. Docker build untested with `distributed-core` — **nice**

### What
`Dockerfile` does `npm ci --omit=dev` in the runtime stage. No prior
verification that `distributed-core`'s native deps (if any) build
cleanly in the production image.

### Why this matters
We've been bitten before by `prom-client` going AWOL in the prod
image. Adding a new dep is a fresh opportunity for the same bug.

### Fix
- During phase 0, run `npm install distributed-core` in a scratch
  Dockerfile build, verify `require('distributed-core')` succeeds at
  runtime, and check image size delta.
- Add a `hack/doctor.sh` section that fails CI if the runtime image
  cannot import the kernel.

### Effort
0.5 days.

### Gates
Phase 0.

---

## Effort summary

| Phase | Pre-work needed | Days |
|---|---|---|
| 0 | §1 (façade), §4 (Redis client split), §14 (Docker check) | 3 |
| 1 | §3 (drain), §6 (health probe), §10 (cluster metrics) | 2.5 |
| 2 | §1 (façade) extended, §2 (WHIP/WHEP refactor), §5 (epoch fencing), §13 (mesh overlap) | 4 |
| 3 | §8 (worker contract + first worker) | 2 |
| 4 | §7 (S3 storage) | 5 |
| any | §9 (multi-pod tests), §11 (flags), §12 (TS toolchain) | 3–6 |

**Bottom line.** Phase 0 needs ~3 days of pre-work. Phase 1 is
addressable without more work *if* phase 0's prep is done. Phase 2
is the expensive one — ~4 days of refactor before it can ship safely.
The total readiness budget is roughly two engineer-weeks before any
of the upstream requests in chapter 5 even need to be discussed.

---

Return to the [proposal index](README.md).
