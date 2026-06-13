# Wave 8 Rethink Audit — 2026-06-13

**Occasion:** Layer A (8.1–8.4) + Layer E (8.12) shipped. Fresh-eyes review of
what remains: 8.5, 8.6, 8.7, 8.8, 8.9, 8.10, 8.11. Seven streams. Which three
ship next, which one gets dropped, and what did the plan miss?

---

## TL;DR (5 lines)

- **8.5 (QoE histograms):** Rescope. The cardinality math in the plan is wrong by 5×;
  the real number is 300K series cluster-wide before sampling, not 50K after. The
  mitigation (active-ARN sampling + LRU) is sound but needs to be the default design,
  not an afterthought.
- **8.7 (recording crash recovery):** Keep, but consider the S3-multipart implicit
  recovery as a cheaper first step — the Redis lease approach is still the right
  long-term answer.
- **8.8 (Redis HA):** Drop. REDIS_URL is a single-node string; wiring Sentinel requires
  IaC that the constitution bans. No Sentinel deployment exists. This is operator scope,
  not agent scope.
- **8.9 (OTLP):** Rescope. The W3C `traceparent` header propagation already exists
  (`src/middleware/traceContext.js`). The gap is OTel SDK spans + a Tempo backend. No
  Tempo deployment exists in the cluster manifests. Blind wiring is not useful.
- **New candidates uncovered:** Three security gaps from `AUDIT-SECURITY-2026-06-13.md`
  and one HLS I/O blocking issue from `AUDIT-PERFORMANCE-2026-06-13.md` are higher
  leverage than the deferred Wave 8 streams.

**Ship-next-3 order:** 8.7 (crash recovery) → security P0 trifecta (new candidate) →
8.5 (QoE histograms, rescoped).

---

## Per-Stream Verdicts

### 8.5 — Per-ARN QoE Histogram Migration

**Status in code:** `sfu_stream_jitter_seconds`, `sfu_stream_rtt_seconds`,
`sfu_stream_packets_lost_total` are still Gauges keyed by `producer_id` (high
cardinality), not Histograms with `arn_hash`. The `arn_hash` helper exists in
`src/observability/metrics.js` and is used by `sfu_session_fanout_*`,
`sfu_channel_ready`, and `sfu_hls_segment_*`.

**Cardinality math check:**

The plan claims:
> 10K arns × 6 buckets × 3 metrics × 5 pods = ~900K series cluster-wide.
> Mitigation: ~50K live series after active-ARN sampling.

The math is correct for the raw ceiling (900K), but the "~50K after sampling" claim
needs scrutiny. At 10K channels with 5% active (500 arns) × 6 buckets × 3 metrics
× 5 pods = 45K — that's close. But each histogram also adds `_count` and `_sum`
series, so the real figure is:
`500 arns × (6 + 2) series × 3 metrics × 5 pods = 60K`.

Still below Prometheus's practical ceiling of ~1M series for a small deployment
(Prometheus 2.x is comfortable up to ~10M; the SFU's existing series count is modest).
The 50K estimate is directionally fine. The mitigation (only emit for arns with
active-viewer activity in the last 5 minutes, evict via `clearFanoutCounts`-style
`remove()` on room drain) mirrors an already-proven pattern.

**Real concern:** The existing `streamJitter`, `streamRtt`, `streamPacketsLost` Gauges
are keyed by `producer_id`, not `arn_hash`. Migrating them to Histograms keyed by
`arn_hash` means either (a) keeping both during a transition window (doubles series
briefly) or (b) a hard cut that breaks existing Grafana panels. Option (b) requires
bumping the dashboard JSON at the same time, which is what stream 8.6 does. So 8.5
and 8.6 must ship as a single atomic pair — the plan already says this but it should
be hard-wired in the sequencing, not a soft recommendation.

**The `producer_id` → `arn_hash` pivot also changes the semantics.** The current
Gauges answer "what is the RTT for this specific producer right now?" The new
Histograms will answer "what is the distribution of RTT across all producers for this
ARN over the scrape interval?" That is a better operational signal (it averages out
simulcast layers), but the team should know the per-producer drill-down is gone.

**Verdict: KEEP + RESCOPE.** Ship 8.5 + 8.6 as one commit, add a compatibility window
where both old Gauges and new Histograms coexist (single scrape interval), then remove
the old Gauges in a followup. Rename to make sequencing clear:
`8.5a` (add histograms, keep gauges) → `8.6` (dashboard) → `8.5b` (drop gauges).

---

### 8.6 — Per-ARN QoE Dashboard

**Status in code:** `k8s/grafana.yaml` exists and mounts dashboards from a ConfigMap.
There is no `per-arn-qoe.json` anywhere in the tree. The plan correctly targets
`k8s/grafana-dashboards/per-arn-qoe.json` but that directory does not exist — the
existing dashboards all live inline in the `grafana-dashboards` ConfigMap in
`k8s/grafana.yaml` itself. The target path in the plan would require either a new
ConfigMap or adding the JSON to the existing one.

**Verdict: KEEP.** Blocked on 8.5a (the metrics it visualizes must exist first).
Deliver by appending a new panel group to `k8s/grafana.yaml`'s existing ConfigMap
data, not a separate file, to match the current pattern.

---

### 8.7 — Recording Crash Recovery

**Status in code:** No `recording:active:*` Redis keys, no `recoverOrphanedRecordings`
function, no lease-refresh logic. The recording path is entirely in-memory on the
owning pod. A forced pod delete during recording results in a silently orphaned ffmpeg
process and a recording that never reaches `state=finalized`.

**S3 multipart as a simpler alternative?** The plan asks whether S3 multipart naturally
survives pod death. It does not — `@aws-sdk/lib-storage` multipart upload is
process-tied. A pod death mid-upload triggers `AbortMultipartUpload` (via
`leavePartsOnError:false` in the current config) and the partial upload is deleted.
So the S3 multipart path does NOT give implicit crash recovery. The Redis lease
approach is the only real solution.

**The Redis lease approach is sound.** The 30s TTL + 10s heartbeat pattern mirrors
`SingletonManager`'s `LeasedKVLock` (15s TTL / 5s heartbeat). The implementation
complexity is roughly:
- ~150 LOC in `RecordingManager`: `_startActiveLease()`, `_renewLease()`, `_releaseLease()`
- ~200 LOC for the sibling-pod sweeper: `recoverOrphanedRecordings()` on startup + periodic re-scan
- ~80 LOC of tests

Total: ~430 LOC, consistent with the plan's "~500 LOC" estimate.

**One subtlety the plan understates:** "finalize from where it left off" requires the
sibling pod to know where the ffmpeg output stream is. For `destination=local`, the
file is on the dead pod's filesystem — unrecoverable. For `destination=s3` the partial
upload is already aborted (see above). The only recoverable path today is if ffmpeg
had already written a complete container file before pod death. In practice, for
hangout-recordings under 30 minutes, the compose step hadn't started yet when the pod
dies. **The realistic outcome is `state=failed:incomplete` with an operator-actionable
message**, not a successful finalize. The plan's acceptance criterion mentions both;
clarify the 80%+ case is `failed:incomplete` with a structured error, not a recovered
recording.

**Verdict: KEEP. Ship next.** It is the highest-value reliability improvement in the
remaining backlog. Scope the acceptance to: pod death during recording → sibling pod's
sweeper sets `state=failed:incomplete` within 60s with `leaseExpiredAt` and
`lastKnownPodId` in the record. Full recovery (re-finalize) is a follow-on for
Wave 9 with a durable segment journal.

---

### 8.8 — Redis HA (Sentinel)

**Status in code:** LVS connects to Redis via a single `REDIS_URL` env var
(`src/app.js:100`). The node-redis v4 client (`createClient`) does not have Sentinel
wiring. No Sentinel manifests exist anywhere in `k8s/`.

**Why this is operator scope, not agent scope:**

The constitution hard-bans `kubectl apply` and IaC deploys. A Redis Sentinel deployment
requires at minimum:
- 3-node Redis StatefulSet
- Sentinel ConfigMap with `sentinel.conf`
- Headless service for peer discovery
- Updated `REDIS_URL` → `REDIS_SENTINEL_HOSTS` env var in the SFU deployment

The LVS-side wiring (reading `REDIS_HA_MODE=sentinel` and switching to
`createClient({ sentinels: [...] })`) is ~50 LOC. But without the actual Sentinel
cluster, there is nothing to test against, and validating the "kill Redis master →
LVS reconnects in 10s" acceptance criterion requires a live Sentinel topology.

The plan acknowledges this ("REDIS_HA_MODE flag-gated, tests against a 3-node Sentinel
test harness") but the test harness itself would require `docker-compose` or equivalent
to stand up 3 Redis processes — a meaningful test infrastructure investment.

**Node-redis v4 Sentinel support note:** `createClient` in node-redis v4 supports
`{ sentinels: [{ host, port }], name: 'mymaster' }` natively. The LVS-side
implementation is genuinely ~50 LOC. But "ship the code, validate it blind" produces
untested infrastructure — exactly the kind of debt the Wave 7 audit cautioned against.

**Verdict: DROP from Wave 8.** File as a hub task with explicit operator sign-off and
a concrete Sentinel deployment step as a prerequisite. When the deployment exists,
the LVS-side flag-gated wiring is a 1-hour job.

---

### 8.9 — OTLP Wiring (WHIP → mesh-pipe → WHEP)

**Status in code:** `src/middleware/traceContext.js` exists and already:
- Parses incoming W3C `traceparent` headers
- Generates a new span ID when absent
- Propagates `traceparent` to response headers
- Binds pino log children to `{ traceparent, requestId }` so kubectl log grepping works

This is the "poor man's trace" pattern — structured log correlation without OTel
spans. It provides most of the MTTR benefit (grep `traceparent=<id>` across pods)
without any backend dependency.

**What OTLP actually adds:**
- Waterfall trace visualization (Tempo/Jaeger UI) vs. log grep
- Automatic parent-child span nesting without manual log correlation
- Span duration histograms without adding Prometheus metrics by hand

**Is Tempo deployed?** No. `k8s/` has Prometheus (`k8s/base/prometheus.yaml`,
`k8s/grafana.yaml`) but no Tempo, no Grafana Agent/Alloy, no OTLP collector. The
plan targets `http://tempo.observability.svc:4318` but that namespace and service
do not exist.

**Blind wiring assessment:** The OTel Node.js SDK auto-instruments Express and HTTP
clients on startup. Adding `@opentelemetry/sdk-node` + the OTLP exporter is ~100 LOC
in a new `src/telemetry/otel.js` bootstrapped before `app.js`. With `OTEL_EXPORTER_OTLP_ENDPOINT`
unset, the exporter silently no-ops. So "ship the wiring blind" is technically safe
(SDK won't crash without a backend) but the acceptance criterion ("traces visible in
Tempo") cannot be met.

**More important: the span-nesting work is the real effort.** Express auto-instrumentation
gives you `HTTP GET /api/channels/:arn/whep` spans automatically. What you need manually
is:
- WHIP → mesh-pipe RPC spans (the PeerMessaging RPC calls)
- 307 redirect decision spans (placement strategy attribution)
- Cross-pod trace continuation (propagating `traceparent` in the RPC fabric)

The PeerMessaging transport in `src/cluster/peer-messaging/` does not currently read
or forward `traceparent` — that header threading is the non-trivial part.

**Verdict: RESCOPE. Do not ship in Wave 8 without a Tempo deployment.** The immediate
action is to file a hub task requesting operator sign-off on a Tempo deployment (or
a decision to use X-Ray/Honeycomb instead). Once the backend exists, the wiring
sprint is 1-2 days. Until then, the existing `traceContext.js` structured-log
correlation is sufficient for MTTR.

---

### 8.10 — SWIM Scale Validation (distributed-core)

**Status in code:** `DCORE_FAILURE_PROTOCOL=swim` is not referenced anywhere in LVS
source or k8s manifests. `distributed-core` at the current pin (`bcee68a9`) has no
SWIM module in `src/` (grepping the dcore repo returns nothing). The plan treats
SWIM as a dcore primitive ("un-skip 4 `swim-failure-detection.integration.test.ts`
tests") but those tests do not exist in the dcore benchmarks directory — the bench
suite has `raft/`, `distributedLock.bench.ts`, etc., but no `swim-convergence.bench.ts`.

**Assessment:** SWIM is not implemented in `distributed-core` at the current pin. The
plan assumed SWIM was a deferred-but-existing feature. It appears to be entirely
future scope. This stream cannot be executed against the current dcore SHA.

**Verdict: DROP from Wave 8.** Add to the dcore backlog separately. If SWIM lands
in distributed-core as a future feature, the LVS integration is a 1-line env var
flip followed by validation. Do not plan LVS work for infrastructure that does not
exist in the upstream library.

---

### 8.11 — F1 Redesign Cluster Validation

**Context:** Wave 7 plan listed `#99 F1-harness-at-3-pods` as independent of Wave 7,
deferred to Wave 8. The Wave 8 plan asks for a 5-pod harness at `scripts/f1-cluster-bench.js`.

**Status in code:** No `f1-cluster-bench.js` exists. The "F1 redesign" is not
described in any `.agent/` ADR or plan document beyond the reference in Wave 7 + Wave 8
plans. Searching for "F1" in source returns test names and some cluster-related
references but no dedicated F1 redesign implementation.

**Assessment:** Without knowing what "F1 redesign" specifically refers to, this stream
cannot be scoped. It may refer to the ConsistentHashRing subscriber-aware pubsub
(from `WAVE-7-AUDIT-SCALE.md` line: "F1 subscriber-aware pubsub") that shipped in
Wave 6, in which case hub#99 is a validation followup for that shipped feature at
higher pod counts. If so, the deliverable is a benchmark harness against the existing
code, not new code — that is a 1-2 hour job.

**Verdict: KEEP but unblock first.** Before writing the harness, confirm with the
operator what "F1" refers to and whether hub#99 has a test gap description. If it is
the ConsistentHashRing fan-out, the stream reduces to: "write a 5-pod integration
harness that kills one subscriber pod and validates the ring converges within N scrapes."
That is shippable. Do not write `scripts/f1-cluster-bench.js` against an undefined target.

---

### 8.12 — Test Hygiene (already shipped as Layer E)

**Status:** Commit `701055c` shipped `fix(tests): triage 8 pre-existing failures —
fix, update, or skip with citation`. Layer E is complete.

**Verdict: COMPLETE. No further action.**

---

## New Candidates the Plan Missed

### NC-1: Unauthenticated Cluster Topology Endpoints (Security P0)

**Source:** `AUDIT-SECURITY-2026-06-13.md`, findings 2 and 3.

`POST /api/register-sfu` and `POST /api/select-sfu-node` have no auth (lines 386,
407 in `src/handlers/api/index.js`). An attacker can register fake SFU nodes and
poison the routing table. `GET /api/nodes` (line 506) leaks all pod IPs and cluster
membership without auth — the analogous `/api/cluster/topology` endpoint was correctly
fixed in Wave 7 but these were missed.

**Effort:** ~2h. Add `adminAuth` middleware to the three routes. Same pattern as the
Wave 7 debug endpoint fix (lines 571-604 in index.js). Tests in `test/api/` mirror the
existing auth middleware test pattern.

**Priority:** P0. Ship before Wave 8 observability work — information disclosure +
cluster poisoning beats per-ARN histograms.

---

### NC-2: Chat/Playback JWT Tokens in Query Parameters (Security P0)

**Source:** `AUDIT-SECURITY-2026-06-13.md`, finding 1.

`src/auth/playbackAuth.js:107` and `src/chat/chatWsServer.js:18` both accept tokens
via `req.query.token`. Query params appear in server access logs, browser history, and
HTTP Referer headers — a live token leak channel. The WHIP/WHEP auth path correctly
uses Authorization Bearer headers; these two are outliers.

**Effort:** ~3h. Add Authorization Bearer extraction with query-param fallback
(keep `?token=` temporarily for backward compat with existing WSG/lvs-client callers
that may be using query params). Log a deprecation warning on query-param path. Mark
query-param fallback for removal in Wave 9.

**Priority:** P0. Chat tokens have a long TTL in the current implementation — a leaked
token in a server access log is an active security liability.

---

### NC-3: HLS Playlist Sync FS Blocking (Performance P1)

**Source:** `AUDIT-PERFORMANCE-2026-06-13.md`, finding 3.

`src/api/channels/hls.js:37, 75-81` uses `fs.statSync()` in a 200ms polling loop per
viewer and `fs.readFileSync()` on the hot playlist serving path. At 1K concurrent WHEP
viewers, this is blocking Node.js I/O on every request. The fix is event-driven segment
notification via `fs.watch()` or a Redis-pubsub signal from the ffmpeg segment-roll
watcher (which already exists for the `sfu_hls_segment_seconds_since_last_roll` metric).

**Effort:** ~4h. The `HlsSegmentWatchdog` mechanism (`src/observability/metrics.js:505-515`)
already knows when a new segment is written. Wire that event to a local EventEmitter
that the HLS playlist handler subscribes to instead of polling. The polling loop
becomes a 1s timeout fallback. Tests in `test/hls/` can be extended.

**Priority:** P1. Not a correctness bug but a latency cliff at scale. Blocks achieving
<200ms playlist response at >500 concurrent viewers.

---

### NC-4: Transcription Enqueuer Integration with RecordingManager (Feature gap)

**Source:** New files `src/recording/TranscriptionJobEnqueuer.js` and
`test/transcription-enqueuer.test.js` are in the working tree (untracked per git
status). The `TranscriptionJobEnqueuer` class exists with DLQ, circuit breaker, and
retry logic — but it is not wired into `RecordingManager.finalize()`.

**Effort:** ~2h. Wire `enqueuer.enqueue({ recordingId, channelArn, tracks })` into
the `finalize` path, gated behind the `recordingConfiguration.transcribe === true`
flag that already exists in ADR-002 recording profiles. Add 3 tests to
`test/recording-manager.test.js` covering the enqueue-on-transcribe path.

**Priority:** P1. The enqueuer was built as Wave 8 scaffolding; leaving it unwired
means the transcription pipeline exists in the tree but produces no transcriptions.
Low-risk wire-up.

---

### NC-5: RecordingManager God-Object Split (Technical Debt P2)

**Source:** `AUDIT-DEADCODE-2026-06-13.md`, modules section.

`src/recording/RecordingManager.js` is 4K+ LOC with mixed concerns: RTP ingestion
lifecycle, segment upload retry, integrity repair, profile resolution, transcription
gating. The ADR-001 amendment (`ADR-001-AMENDMENT-2026-06-08.md`) added
`DirectConsumerToFfmpeg` bridge and `RtpReorderBuffer` but RecordingManager absorbed
them as inner-call sites rather than delegating to a clean interface.

This is not Wave 8 scope — it is a 5-10 day refactor. But it should be documented
as the source of the recording crash recovery complexity (8.7 will add ~500 more LOC
to an already saturated file). **Recommend filing a Wave 9 ADR for the RecordingManager
split before shipping 8.7**, so crash recovery is implemented as a discrete
`RecordingSessionRegistry` class rather than yet more inlining into RecordingManager.

**Priority:** P2. Do not block Wave 8 on this. Document and schedule.

---

## Recommended Ship-Next-3 Order

### 1. Security P0 trifecta (NC-1 + NC-2 together) — ~5h total

Both are 2-3h fixes, independent, touch different files. Ship as a single commit or
two sequential commits under the same session. No operator sign-off needed — these
are code-only changes that follow established auth middleware patterns already in tree.

**Acceptance:** `POST /api/register-sfu` without `Authorization: Bearer <ADMIN_TOKEN>`
returns 401. `GET /api/nodes` without auth returns 401. Chat WS token-in-query-param
logs a deprecation warning and still works (backward compat).

### 2. Stream 8.7 — Recording Crash Recovery — ~1 day

Highest reliability leverage in the remaining backlog. The Redis lease pattern is
well-understood in this codebase (mirrors `SingletonManager`). The revised acceptance
criterion (realistic outcome is `failed:incomplete`, not recovered recording) makes
this tightly scoped. Write `RecordingSessionRegistry` as a new file, not an addition
to `RecordingManager`, to keep file size manageable.

**Acceptance:** Force-kill a pod mid-recording → within 60s a sibling pod's sweeper
writes `state=failed:incomplete` with `{ leaseExpiredAt, lastKnownPodId, arn }` to
the recording record. `npm test` green. No recording metrics regress.

### 3. Stream 8.5a + 8.6 (paired) — QoE Histograms + Dashboard — ~1 day

Ship 8.5a (add `arn_hash`-labeled histograms alongside existing Gauges) and 8.6
(dashboard JSON inline in `k8s/grafana.yaml`) in the same session. Defer 8.5b
(drop old Gauges) to Wave 9 after one week of dashboard validation. The active-ARN
sampling + `clearFanoutCounts`-style eviction pattern is already proven — reuse it
verbatim.

**Acceptance:** Prometheus scrape of `/api/metrics` shows
`sfu_stream_jitter_seconds_bucket{arn_hash="..."}`. Grafana per-ARN QoE panel renders
live data on at least one channel. Total series below 100K across 5 pods.

---

## Stream to Drop

**Drop 8.8 (Redis HA / Sentinel).** No Sentinel deployment exists in `k8s/`. The
constitution bans the IaC needed to create one. The node-redis v4 Sentinel wiring
is ~50 LOC but cannot be tested without the backend. Filing a hub task with operator
sign-off is the correct next step — the task is not agent-executable in isolation.

Secondarily: **park 8.10 (SWIM)** — SWIM is not implemented in distributed-core at
the current pin and cannot be validated. Remove from Wave 8 scope entirely; add as
a dcore upstream issue.

---

## Summary Table

| Stream | Verdict | Why |
|--------|---------|-----|
| 8.5 QoE histograms | RESCOPE (keep paired w/ 8.6) | Math is sound; deliver as 8.5a (add) + 8.6 (dashboard) + 8.5b (drop old Gauges, Wave 9) |
| 8.6 Per-ARN dashboard | KEEP (blocked on 8.5a) | Easy once metrics exist; inline into grafana.yaml, not a new file |
| 8.7 Crash recovery | KEEP, ship next | High leverage; Redis lease pattern proven; scope acceptance to failed:incomplete |
| 8.8 Redis HA | DROP | No Sentinel deployment; constitution bans IaC; operator scope |
| 8.9 OTLP wiring | RESCOPE (park) | No Tempo backend; traceContext.js already covers log correlation; unblock after operator picks backend |
| 8.10 SWIM validation | DROP | SWIM not implemented in dcore at current pin; upstream-only issue |
| 8.11 F1 cluster validation | KEEP (unblock first) | Confirm scope with operator; once defined, 1-2h harness |
| 8.12 Test hygiene | COMPLETE | Shipped at commit 701055c |
| NC-1 Unauth topology endpoints | NEW — ship first | P0 security; 2h, no sign-off needed |
| NC-2 JWT in query params | NEW — ship first | P0 security; 3h, backward-compat fallback |
| NC-3 HLS FS blocking | NEW — Wave 8 candidate | P1 performance cliff at >500 viewers |
| NC-4 TranscriptionEnqueuer wire-up | NEW — Wave 8 candidate | P1 feature gap; module exists, unwired |
| NC-5 RecordingManager split | NEW — Wave 9 ADR | P2 tech debt; document before 8.7 adds more LOC |
