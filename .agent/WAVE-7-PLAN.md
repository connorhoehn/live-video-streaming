# Wave 7 Plan

**Status:** Proposed  
**Date:** 2026-06-12  
**Synthesized from:** All 4 parallel audit files + direct codebase read.
- `.agent/WAVE-7-AUDIT-SCALE.md` — algorithmic walls, bucket/unicast/CRDT fixes
- `.agent/WAVE-7-AUDIT-PROD-HARDENING.md` — auth, blast-radius, WHIP drain, memory limit
- `.agent/WAVE-7-AUDIT-OBSERVABILITY.md` — missing runbooks, WHEP histogram, alerts
- `.agent/WAVE-7-AUDIT-CONSUMER.md` — SDK ICE-restart, IVS SendEvent, WSG seed fix

---

## TL;DR

Wave 6 closed the distributed-core flip, ADR-003 room-affinity placement,
stampede-gate migration, and late-join recovery. Wave 7 closes four groups of
gaps that are either time-boxed (deprecated metric alias), security-visible
(unauthenticated debug endpoints, WHIP drain guard missing), or directly blocking
the VNL adoption story (IVS SendEvent missing, SDK has no ICE-restart, scale
walls not yet flipped). All four themes are shippable in 1-2 focused sessions
with 10 agents and have clear acceptance gates. High-effort items (Redis HA,
OTLP distributed tracing, per-ARN QoE histograms, recording crash-recovery) are
explicitly cut — they belong in Wave 8 with operator sign-off.

---

## Top-3 (really 4) Themes

### Theme 1: Production Hardening — Quick Wins with High Blast-Radius

**Why this, why now.**  
The PROD-HARDENING audit found three P0 gaps that require 3-line fixes or less:
(a) `/api/debug/state`, `/api/debug/aggregate`, `/api/debug/cluster-membership`,
`/diag`, and `/api/debug/ice-config` are fully unauthenticated — source comment
literally reads "no auth required"; (b) WHIP does not check `lifecycle.isDraining()`
but WHEP does — a pod mid-drain continues accepting new publishers that it will
drop seconds later; (c) `k8s/base/sfu.yaml` has a 512 MiB memory limit with no
`NODE_OPTIONS=--max-old-space-size`, meaning Node.js's ~1.5 GB default heap will
OOM-kill the pod before V8 GC intervenes, which triggers the recording-loss cascade.
Also the `recording-upload-retry` queue is a shared Redis LIST keyed without
`nodeId`, meaning pod B dequeues pod A's entries with a local filesystem path
that `ENOENT`s every time.

**Why not later.**  
The debug-endpoint gap is a live information disclosure. The WHIP drain gap means
every rolling restart drops in-flight publishers. The memory limit gap means every
real load event triggers a silent OOM recording loss. The retry queue bug means
every graceful drain retries silently burn all 5 attempts with `ENOENT`.

---

### Theme 2: Operator Loop Completion (Alerts + Runbooks + Deprecated Metric Cleanup)

**Why this, why now.**  
Three alert runbook URLs in `prometheus-rules.yaml` are dead links (routing-health
group). `sfu_session_fanout_skew` has a hard-coded removal date of `2026-08-01`
in `src/observability/metrics.js` — 7 weeks out. Four P0/P1 alerts the
observability audit identified are missing: recording finalization stall, mediasoup
worker restart rate, no-singleton-leader, WHEP success rate (needs a WHEP latency
histogram first). The `docs/runbooks/RUNBOOK-CORRELATE-FAILED-JOIN.md` is a stub.

**Why not later.**  
Dead runbook links mean live alerts produce 3 AM dead-ends. The alias removal is
time-boxed. Adding the 4 missing alerts + the WHEP histogram is pure YAML + 20
lines of metrics.js — low effort, high on-call value.

---

### Theme 3: Scale Walls — Near-Zero-Effort Unlocks

**Why this, why now.**  
The SCALE audit identified 5 walls with fixes ranging from 1 env var to 10 lines.
Three are marked critical/high:
- **Wall 1 (CRITICAL):** `PEER_LOAD_USE_BUCKET=true` — 1 env var. The bucket read
  path exists and is already dual-writing. The legacy `KEYS` path blocks Redis at
  200 pods.
- **Wall 2 (HIGH):** `STREAM_EVENTS_TRANSPORT=peer` + 5-line wildcard guard. Wave 6
  shipped the unicast path but left `dual` as bake-in default — doubling Redis write
  amplification with no benefit once the peer path is validated.
- **Wall 3 (HIGH):** 3 lines in `kernel.js` to bound CRDT tombstone TTL and updateLog.
  Defaults are `Infinity` — at 10K channels with 5% hourly churn, unbounded memory
  growth toward OOM over weeks.
- **Walls 4 + 5 (MEDIUM):** `resumeConsumer()` O(N) scan → index lookup (~10 lines);
  `recordings:<arn>` Redis list capped with `lTrim` (3 lines).

**Why not later.**  
Wall 1 is CRITICAL at scale. Wall 3 will cause OOM before any planned scale testing
if left at `Infinity`. All are sub-30-line changes.

---

### Theme 4: Consumer-Side — SDK ICE-Restart + IVS SendEvent + WSG Seed Fix

**Why this, why now.**  
The CONSUMER audit found three high-impact gaps that directly block VNL adoption or
cause silent production failures:
- **G1 + G11 (ICE-restart):** `WhepSubscriber` never triggers ICE-restart on
  `iceConnectionState === 'failed'`. The SFU already supports WHEP PATCH at
  `/:arn/whep/:transportId`. Every real-world NAT rebinding / mobile radio switch
  silently freezes the remote tile.
- **G6 (IVS SendEvent):** `POST /api/channels/:arn/chat/events` does not exist.
  33 VNL callsites depend on it for moderation/lobby/promo events. This is the
  single biggest blocker for VNL dropping `@aws-sdk/client-ivschat`.
- **G4 (WSG seed fix):** At N>1 gateway pods `gossipPeers` stays 0 because
  `bootstrapViaFacade()` in WSG never feeds pre-boot Redis peer list into
  `transport.seedNodes`. The fix is a `register.listPeers()` call before
  `Cluster.create()` — ~4h of WSG work, already cross-repo edit-granted.

**Why not later.**  
VNL adoption is the constitution's north-star. The ICE-restart gap means production
sessions fail silently on every network hiccup. The WSG split-brain causes every
multi-pod deployment to misclassify all pods as partitioned at boot.

---

## Per-Theme Breakdown

---

### Theme 1: Production Hardening — Quick Wins

#### Stream 1.1 — Auth-gate all `/api/debug/*` and `/diag` endpoints (P0 security)

**Deliverable:** In `src/handlers/api/index.js`, wrap every unauthenticated debug
route with `adminAuth` middleware:
- `GET /api/debug/state`
- `GET /api/debug/aggregate`
- `GET /api/debug/cluster-membership`
- `GET /api/debug/ice-config`
- `GET /diag` (if mounted without auth)

**Acceptance criteria:**
- `curl -s http://sfu:3001/api/debug/state` (no token) returns 401.
- `curl -s -H "Authorization: Bearer $ADMIN_TOKEN" ...` returns 200.
- Existing unit tests for `/api/debug/state` pass (auth is now mocked in tests).

**Agent effort:** 1 agent.

---

#### Stream 1.2 — WHIP drain guard (P0 correctness)

**Deliverable:** Add the same `isDraining()` guard that WHEP has to the WHIP
handler at `src/api/channels/index.js`. Three lines: check `lifecycle.isDraining()`,
return 503 with `Retry-After: 15`, return early.

**Acceptance criteria:**
- A pod in drain state returns 503 on WHIP requests immediately.
- Existing WHIP unit tests pass.
- A new unit test asserts 503 when `isDraining()` returns true.

**Agent effort:** 1 agent.

---

#### Stream 1.3 — Fix k8s memory limit + NODE_OPTIONS (P0 blast-radius)

**Deliverable:** Two k8s changes:
1. `k8s/overlays/ec2/sfu-env-patch.yaml`: add
   `NODE_OPTIONS: "--max-old-space-size=768"` (75% of 1 GiB limit).
2. `k8s/overlays/ec2/sfu-env-patch.yaml` or `k8s/base/sfu.yaml`: raise memory
   limit from 512 MiB to 1 GiB in the EC2 overlay (resources section in the patch).
   Also set `MEDIASOUP_WORKERS: "2"` explicitly so multi-CPU host nodes don't spin
   up workers × host CPUs.

**Acceptance criteria:**
- `sfu-env-patch.yaml` includes `NODE_OPTIONS` and `MEDIASOUP_WORKERS`.
- `kubectl apply -k k8s/overlays/ec2/` applies clean.
- The base manifest's 512 MiB default is not changed (local dev is fine as-is).

**Agent effort:** 1 agent.

---

#### Stream 1.4 — Namespace recording-upload-retry queue by nodeId (P1 recording correctness)

**Deliverable:** In `src/recording/recording-upload-retry.js`, change the Redis
queue key from `'recording-upload-retry'` to `'recording-upload-retry:${nodeId}'`.
Read `nodeId` from `process.env.NODE_ID || 'unknown'` (same pattern as
`metrics.nodeLabel()`). Add a comment explaining why cross-pod localPath reads
silently `ENOENT`.

**Acceptance criteria:**
- Queue key is `recording-upload-retry:<nodeId>`.
- Existing upload-retry unit tests pass (they should be testing the key name).
- No cross-pod queue contamination: a test spins up two "pods" with different
  nodeIds and asserts they don't share queue entries.

**Agent effort:** 1 agent.

---

### Theme 2: Operator Loop Completion

#### Stream 2.1 — Write the 3 missing routing-health runbooks (P0 alert dead-links)

**Deliverable:** Three new markdown runbooks:
- `docs/runbooks/RUNBOOK-CLAIM-REDIRECT-LOOPS.md` — `SfuClaimRedirectLoopRising`
- `docs/runbooks/RUNBOOK-PROXY-HOP-ERRORS.md` — `SfuProxyHopErrorRate`
- `docs/runbooks/RUNBOOK-ADMISSION-REDIRECT-CHAIN.md` — `SfuAdmissionRedirectChainTooLong`

Each follows the existing pattern: symptom, likely causes, kubectl/redis triage
commands, mitigation steps, escalation path.

**Acceptance criteria:**
- All alert `runbook_url` entries in `prometheus-rules.yaml` point to files that
  exist on disk.
- Each runbook has at least 2 triage paths with concrete Prometheus queries and
  kubectl commands.

**Agent effort:** 1 agent.

---

#### Stream 2.2 — Add WHEP latency histogram + 5 missing alert rules (P0/P1 alerts)

**Deliverable:**
1. In `src/observability/metrics.js`: add `sfu_whep_duration_seconds` histogram
   (same shape as `sfu_whip_duration_seconds`). Instrument at the WHEP POST handler
   in `src/api/channels/whep.js` (the WHIP path is already instrumented — mirror it).
2. In `k8s/base/prometheus-rules.yaml`, add 5 new alert rules in a new group
   `sfu-recording-and-worker-health`:
   - `RecordingFinalizeSlow`: `histogram_quantile(0.95, sfu_recording_finalize_seconds_bucket) > 120s` for 5m.
   - `MediasoupWorkerRestarting`: `rate(lvs_worker_restart_total[5m]) > 0` for 2m.
   - `SingletonLeaderMissing`: `dcore_election_leader{group=~"recording-gc|channel-reaper"} == 0` for 5m.
   - `RecordingUploadFailureRate`: `rate(sfu_recording_upload_seconds_count{outcome="fail"}[5m]) / rate(sfu_recording_upload_seconds_count[5m]) > 0.1` for 5m.
   - `SfuWhepSuccessRateLow`: symmetrical to `SfuWhipSuccessRateLow`, using the new `sfu_whep_duration_seconds` histogram.
3. Add `docs/runbooks/RUNBOOK-RECORDING-FINALIZE.md` (covers finalize failure
   triage; referenced by `RecordingFinalizeSlow`).

**Acceptance criteria:**
- `grep 'sfu_whep_duration_seconds' src/observability/metrics.js` matches.
- `kubectl apply -k k8s/overlays/ec2/` applies clean.
- `npm test` passes (metrics unit tests).

**Agent effort:** 2 agents (1 histogram + 1 alerts YAML).

---

#### Stream 2.3 — Remove deprecated sfu_session_fanout_skew alias (time-boxed 2026-08-01)

**Deliverable:** Remove `fanoutSkew` gauge from `src/observability/metrics.js`
and all call sites (`setFanoutCounts`, `clearFanoutCounts`, module.exports).
Update `k8s/grafana.yaml` dashboard panels that reference `sfu_session_fanout_skew`.
Update unit tests.

**Acceptance criteria:**
- `grep -r 'sfu_session_fanout_skew' src/ k8s/` returns zero matches.
- `npm test` passes.
- The DEPRECATED comment block removed.

**Agent effort:** 1 agent.

---

#### Stream 2.4 — Fill RUNBOOK-CORRELATE-FAILED-JOIN.md + pod drain runbook (P1)

**Deliverable:**
1. Fill the stub at `docs/runbooks/RUNBOOK-CORRELATE-FAILED-JOIN.md` with the
   hangout triage guide: `sfu_channel_ready`, `sfu_session_consumer_wiring_skew`,
   `sfu_session_consumers_per_pod`, Redis RoomMembership viewer-set inspection,
   log correlation via `channel.ready` and `session.first_media` events. Covers
   all 5 hangout failure classes from the metrics.js code comments.
2. Write `docs/runbooks/RUNBOOK-POD-DRAIN.md`: how to cordon a pod without
   dropping active sessions (preStop hook behavior, DRAIN_TIMEOUT_MS tuning,
   recording-active countdown).

**Acceptance criteria:**
- Both runbooks exist on disk with at least 2 triage paths each.
- `RUNBOOK-CORRELATE-FAILED-JOIN.md` covers all 5 failure classes with at least
  one Prometheus/Redis query per class.

**Agent effort:** 1 agent.

---

### Theme 3: Scale Walls

#### Stream 3.1 — PEER_LOAD_USE_BUCKET flip (Wall 1, CRITICAL)

**Deliverable:** Add `PEER_LOAD_USE_BUCKET: "true"` to
`k8s/overlays/ec2/sfu-env-patch.yaml` with a comment explaining the bucket vs.
legacy KEYS distinction and why it is load-bearing at >100 pods.

**Acceptance criteria:**
- `sfu-env-patch.yaml` includes `PEER_LOAD_USE_BUCKET: "true"`.
- The existing peer-load code path for `PEER_LOAD_USE_BUCKET=false` still exists
  as fallback (do not delete `_getPeerLoadMapLegacy`).
- `npm test` passes.

**Agent effort:** 1 agent.

---

#### Stream 3.2 — STREAM_EVENTS_TRANSPORT flip + wildcard guard (Wall 2, HIGH)

**Deliverable:**
1. Add `STREAM_EVENTS_TRANSPORT: "peer"` to `k8s/overlays/ec2/sfu-env-patch.yaml`.
2. In `src/ws/streamEvents.js`, gate the wildcard topic publish on
   `this.wildcardSubs.size > 0` (~5 lines). Comment explaining dual → peer
   graduation and rollback procedure.

**Acceptance criteria:**
- `sfu-env-patch.yaml` includes `STREAM_EVENTS_TRANSPORT: "peer"`.
- `wildcardSubs.size === 0` branch does not publish to the wildcard topic.
- Existing stream-events unit tests pass.

**Agent effort:** 1 agent.

---

#### Stream 3.3 — CRDT tombstone TTL + updateLog bound (Wall 3, HIGH)

**Deliverable:** In `src/cluster/kernel.js`, add three config values to the
`Cluster.create()` call:
```js
tombstoneTTLMs: 7 * 24 * 3600 * 1000,
maxUpdateLogEntries: 50_000,
updateLogRetentionMs: 24 * 3600 * 1000,
```
Add a comment referencing the audit finding and memory impact estimate.

**Acceptance criteria:**
- `src/cluster/kernel.js` passes the three values.
- `npm test` passes (singletons/coordination unit tests should not regress).

**Agent effort:** 1 agent.

---

#### Stream 3.4 — resumeConsumer index lookup + recordings list lTrim (Walls 4+5, MEDIUM)

**Deliverable:**
1. In `src/managers/TransportManager.js`, update `resumeConsumer()` to use
   `_consumerIndex.get(consumerId)` lookup instead of the linear `for...of` scan.
2. In `src/recording/RecordingManager.js`, add `lTrim` after each `rPush` to
   `recordings:<arn>`, capping at `parseInt(process.env.LVS_RECORDING_LIST_MAX_ENTRIES, 10) || 500`.

**Acceptance criteria:**
- `resumeConsumer()` no longer iterates all transports.
- `recordings:<arn>` list length never exceeds `LVS_RECORDING_LIST_MAX_ENTRIES`.
- Unit test asserts the cap: push 502 entries, list length = 500.
- Existing transport-manager and recording unit tests pass.

**Agent effort:** 1 agent.

---

### Theme 4: Consumer-Side

#### Stream 4.1 — lvs-client ICE-restart on transport failure (G1 + G11)

**Deliverable:** In `packages/lvs-client/src/whep.js`, implement a 3-step
recovery ladder in `WhepSubscriber`:
1. `iceconnectionstatechange` → `'disconnected'`: start 5s deadline timer.
2. Deadline fires (or `'failed'` directly): PATCH the resource URL with an
   ICE-restart SDP fragment (using the existing WHEP PATCH server-side endpoint
   at `/:arn/whep/:transportId`); if PATCH fails, DELETE + re-POST.
3. Expose state transitions: `LvsClient.connectionState` gains `'recovering'`
   alongside `'connected'`/`'disconnected'`.

**Acceptance criteria:**
- Unit test with a mock PeerConnection that fires `iceconnectionstatechange: 'failed'`
  asserts the PATCH is sent before fallback to DELETE.
- `WhepSubscriber` exports the `recover()` path that can be called directly in tests.
- `npm test` (packages/lvs-client) passes.

**Agent effort:** 2 agents (1 implementation + 1 test coverage).

---

#### Stream 4.2 — IVS SendEvent endpoint (G6 — VNL adoption blocker)

**Deliverable:** In `src/api/channels/index.js` (or a new file under
`src/api/channels/`), implement:
```
POST /api/channels/:arn/chat/events
Authorization: admin or channel-scoped JWT
Body: { eventName: string, attributes?: Record<string, string> }
```
Publishes a `chat:event` typed frame to all stage-WS subscribers for the ARN
via `streamEventsHub.emit(arn, 'chat:event', { eventName, attributes })`.
Admin-gated. Add unit tests covering: success, invalid eventName, auth required.

**Acceptance criteria:**
- `POST /api/channels/:arn/chat/events` with admin token returns 200.
- `POST` without auth returns 401.
- The event reaches a mock streamEventsHub subscriber in tests.
- ~120 LOC implementation + ~80 LOC tests as estimated in the consumer audit.

**Agent effort:** 2 agents (1 implementation + 1 test).

---

#### Stream 4.3 — WSG split-brain seed fix (G4)

**Deliverable:** In `realtime-examples/src/cluster/cluster-bootstrap.js`,
in `bootstrapViaFacade()`, call `register.listPeers()` BEFORE `Cluster.create()`
and populate `clusterConfig.transport.seedNodes` with the result. Handle the case
where DC's `size === 1` facade path needs the `seedNodes` wired (or use the
`WSG_SEED_NODES` env-var workaround if DC doesn't accept it yet).

**Acceptance criteria:**
- A 2-pod WSG test harness (or existing split-brain test) shows `gossipPeers > 0`
  after boot.
- Existing WSG unit tests pass.
- The explicit comment at line 514 of `cluster-bootstrap.js` is updated to
  reflect the fix.

**Agent effort:** 1 agent.

---

## Sequencing

```
Wave 7 DAG

Layer A — pure parallel, no cluster required (10 agents):
  1.1  Debug auth gate (1 agent)             ~30 min
  1.2  WHIP drain guard (1 agent)            ~15 min
  1.3  Memory limit / NODE_OPTIONS (1 agent) ~20 min
  1.4  Retry queue nodeId namespace (1 agent)~30 min
  2.1  3 routing runbooks (1 agent)          ~45 min
  2.3  Remove fanout_skew alias (1 agent)    ~30 min
  2.4  Triage runbook + drain runbook (1 ag) ~45 min
  3.1  PEER_LOAD_USE_BUCKET flip (1 agent)   ~15 min
  3.2  STREAM_EVENTS_TRANSPORT flip (1 agent)~20 min
  3.3  CRDT TTL wiring (1 agent)             ~15 min

Layer B — code changes, can run in parallel with Layer A:
  2.2  WHEP histogram + 5 alerts (2 agents)  ~60 min
  3.4  resumeConsumer + lTrim (1 agent)       ~30 min
  4.1  SDK ICE-restart (2 agents)            ~2 hr
  4.2  IVS SendEvent (2 agents)              ~2 hr
  4.3  WSG seed fix (1 agent)                ~1 hr
```

**Recommended ship order for a single session:**

1. Fan out all Layer A agents in parallel (10 agents, all finish within 1 hour).
2. Fold 2.2 + 3.4 + 4.1 + 4.2 + 4.3 into Layer B immediately (they're
   independent of Layer A outcomes).
3. Commit all green streams to main sequentially as they complete.
4. Run `npm test` after all commits; fix any unexpected failures.

**Wave 6 deferred item dependencies:**

- `#47 WSG split-brain`: Stream 4.3 directly addresses this.
- `#98 F-SWIM seed wiring`: not in Wave 7 — requires live 200-pod topology validation.
- `#99 F1-harness-at-3-pods`: independent of Wave 7 streams.

---

## What's NOT in Wave 7

These are explicitly cut.

**OTLP / Jaeger distributed tracing**: 1-2 days of wiring + sampler design +
backend infra. Critical but not a 1-session deliverable. Wave 8.

**Per-ARN QoE histograms** (`sfu_stream_rtt_seconds_hist`, etc.): 1 day of
metric + dashboard work. Valuable but the existing gauges serve on-call today.
Wave 8.

**Recording crash recovery (Redis-persisted active sessions registry)**: Hard.
Requires a cross-pod hand-off protocol. Wave 8 with operator sign-off.

**Redis HA (Sentinel/Cluster)**: Medium. Requires IaC changes banned by constitution.
Wave 8 with explicit operator sign-off.

**SWIM failure detector (T2-5)**: 1 env var but requires live 200-pod cluster
validation. Not available. Wave 8.

**channelStore.list() KEYS scan (T2-1)**, **TapManager KEYS scan (T2-2)**,
**StreamEventsHub _arnSeq eviction (T2-3)**, **MeshPipeManager outer-map leak (T2-4)**:
Low-cardinality today. File as hub tasks.

**IVS CreateStage params (G7)**, **GetStream stub (G10)**, **StopStream alias (G10)**:
Medium effort. File as hub tasks — valuable for VNL migration but not blocking today.

**lvs-client connectionQualityChanged (G3)**: Declared but unimplemented in types.
Valuable but 1-day effort. Wave 8.

**HPA / autoscaler wiring for sfu_pod_transport_count**: Requires `kubectl apply`.
Banned by constitution. Hub task with operator sign-off.

**`ADMIN_TOKEN` wildcard scoping** (P2 auth): Needs a separate admin key with
no data-plane rights — medium effort, low urgency. Hub task.

**HS256 fallback deprecation gate**: Small but requires gateway migration
coordination. Hub task.

**Per-ARN QoE dashboard** (Recording Pipeline Health, Mediasoup Worker Health):
Depends on per-ARN histograms (Wave 8). Dashboard ship after metrics land.

**`/api/debug/placement` + `/api/debug/singletons` endpoints**: P1 observability
but not urgent. Hub task.

**Pre-existing test failures** (quota-enforcer, chatBans, etc.): Memory note says
these are 6 pre-existing failures to not side-quest from unrelated work.

---

## Success Criteria

At the end of Wave 7, the following should be true that is not true today:

1. **Debug endpoints are auth-gated.** Unauthenticated information disclosure is
   closed. All `/api/debug/*` routes require `ADMIN_TOKEN`.

2. **WHIP drain guard is in place.** A draining pod rejects new publisher sessions
   with 503 + Retry-After rather than silently accepting and dropping them.

3. **Memory limit and worker count are explicit.** The EC2 overlay sets
   `NODE_OPTIONS`, raises memory limit to 1 GiB, and pins `MEDIASOUP_WORKERS=2`.
   OOM-kill on load is no longer silent.

4. **Recording upload retry queue is pod-local.** Cross-pod `ENOENT` silent
   burn-through of retry attempts is closed.

5. **All armed alerts have written runbooks.** Every `runbook_url` in
   `prometheus-rules.yaml` points to a file that exists on disk.

6. **WHEP latency histogram exists.** `sfu_whep_duration_seconds` is instrumented
   and `SfuWhepSuccessRateLow` alert is armed.

7. **Five P0/P1 alerts are armed.** Recording finalize stall, worker restart,
   singleton leader loss, recording upload failure rate, WHEP success rate.

8. **Deprecated metric alias is gone.** `sfu_session_fanout_skew` removed before
   2026-08-01 deadline.

9. **Three near-zero-effort scale walls are closed.** `PEER_LOAD_USE_BUCKET=true`,
   `STREAM_EVENTS_TRANSPORT=peer`, CRDT tombstone TTL bounded. 200-pod topology
   no longer hits Redis KEYS scans or O(N) pubsub on every event.

10. **lvs-client SDK has ICE-restart.** Network interruptions trigger PATCH
    ice-restart before full reconnect fallback. Hanging tiles on network hiccup
    are self-healing.

11. **IVS SendEvent endpoint ships.** VNL's 33 callsites for
    `POST /api/channels/:arn/chat/events` can migrate off `@aws-sdk/client-ivschat`.

12. **WSG gossipPeers is non-zero at boot.** Multi-pod WSG deployments bootstrap
    with seed addresses from the Redis peer register rather than starting partitioned.

---

## Audit Convergence Summary

All four audits pointed at overlapping gaps, which is a healthy signal:

**Strong convergence:** Three audits independently flagged the missing routing
runbooks (OBSERVABILITY as P0, PROD-HARDENING indirectly via blast-radius, SCALE
didn't cover it). Two audits flagged the recording finalize alert gap
(OBSERVABILITY explicitly, PROD-HARDENING via the recording blast-radius section).

**Orthogonal contributions:** PROD-HARDENING uniquely found the unauthenticated
debug endpoints (source comment "no auth required" — nobody else caught it) and the
recording retry cross-pod path bug. CONSUMER uniquely identified the ICE-restart SDK
gap and the 33-callsite IVS SendEvent blocker. SCALE uniquely identified Wall 1
(PEER_LOAD_USE_BUCKET), Wall 3 (CRDT Infinity TTLs), and the recording list lTrim.

**What surprised:** The CONSUMER audit identified `connectionQualityChanged` is
declared in `index.d.ts` but has zero emitters anywhere in the JS — meaning the
type system promises a capability that doesn't exist. Also surprising: the WHIP
drain guard was a 3-line fix that WHEP already had for months. The audits agreed
Wave 7 should be tightly scoped — OTLP tracing, Redis HA, and recording crash
recovery all appeared as "Wave 8" candidates in every audit that touched them.
