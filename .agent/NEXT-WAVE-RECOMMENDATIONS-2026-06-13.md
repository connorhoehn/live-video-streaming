# Next-Wave Agent Recommendations — 2026-06-13

**Synthesized from:** WAVE-8-PLAN.md, AUDIT-WAVE8-RETHINK, AUDIT-SECURITY,
AUDIT-PERFORMANCE, AUDIT-STATE-MACHINES, AUDIT-TEST-COVERAGE, AUDIT-CROSS-REPO,
CONSTITUTION.md, HANDOFF-FROM-WSG-FOLLOWUPS.md, git status (untracked files).

**In-flight (excluded):** H2-B createGuardedHistogram adoption, SWIM un-skip, DTLS #108.

---

## Summary: Top 5 Picks

| # | Stream | Effort | LOC delta |
|---|--------|--------|-----------|
| 1 | Security P0: auth-gate topology + registration endpoints | S | +200 / -0 |
| 2 | MeshPipeManager state-machine correctness (H13 + H15) | M | +120 / -10 |
| 3 | TranscriptionJobEnqueuer wire-up into RecordingManager finalize | S | +150 / -0 |
| 4 | Recording crash recovery — RecordingSessionRegistry + sweeper | L | +450 / -0 |
| 5 | Per-ARN QoE histograms + dashboard (8.5a + 8.6 paired) | M | +300 / +80 |

---

## Pick 1 — Security P0: auth-gate cluster topology and SFU registration endpoints

**One-line:** Add `adminAuth` middleware to `/api/nodes`, `/api/endpoints`,
`/api/peers/stats`, `POST /api/register-sfu`, and `POST /api/select-sfu-node`, which
are currently unauthenticated.

**Effort tier:** S (~2h, ~200 LOC delta)

**Why it matters:** `/api/register-sfu` lets any caller poison the SFU routing table
with fake node entries — trivial cluster DoS. `/api/nodes` + `/api/endpoints` leak full
pod IPs and cluster membership for reconnaissance. The Wave 7 session already fixed
`/api/cluster/topology` with `adminAuth`; these five routes were missed in the same
pass. The pattern is already in tree; this is pure repetition of an established fix.

**File-boundary scope:**
- `src/handlers/api/index.js` — five route registrations (~lines 386, 407, 506, 556, 675)
- `test/api/` — add auth-required cases mirroring existing `admin-auth.test.js` pattern

**Risk:** Low. `adminAuth` middleware already exists and is wired on 10+ routes. The
only prod concern is whether any legitimate internal caller hits these without a token
(e.g., a health probe script); audit callers in `scripts/` and `k8s/` first.

---

## Pick 2 — MeshPipeManager correctness: half-transport leak (H13) + `_pipedByArn` stale index (H15)

**One-line:** Fix two state-machine bugs in `MeshPipeManager`: close the half-allocated
`PipeTransport` on mid-handshake remote crash, and update `_pipedByArn` in
`teardownPipesForRoom` to prevent phantom WHEP 200 responses.

**Effort tier:** M (~3h, +120/-10 LOC)

**Why it matters:**
- H13 leaks a mediasoup C++ PipeTransport + UDP port on every failed handshake (4s
  RPC timeout). Rolling restarts produce ~9 leaks per deploy event; at multi-deploy
  days these accumulate toward worker FD exhaustion. This is a slow-burn reliability
  defect that worsens with operational cadence.
- H15 causes `hasPipedProducerForArn(arn)` to return `true` after `teardownPipesForRoom`
  clears the room, causing the WHEP handler to serve HTTP 201 and call `consume()` on
  an absent producer. This is the mechanism behind "black screen after orphan cleanup"
  in the cross-pod subscriber path — a correctness bug, not a perf issue.

Both fixes are in the same file and require the same surgical try/finally + index update
pattern. Shipping them together bounds the diff and yields a single focused test.

**File-boundary scope:**
- `src/mesh/MeshPipeManager.js` — `ensurePipe()` (~line 414) and `teardownPipesForRoom()` (~line 960)
- `test/mesh/meshpipe-*.test.js` — extend the existing idempotency test with a mid-handshake
  crash scenario and a post-teardown `hasPipedProducerForArn` assertion

**Risk:** Medium. `ensurePipe` is on the hot WHIP fan-out path; the try/finally wrapper
must not swallow errors that the caller needs to handle (re-throw after closing transport).
Test coverage for the crash scenario requires a stub `peerMessaging` that rejects mid-call.

---

## Pick 3 — Wire TranscriptionJobEnqueuer into RecordingManager finalize

**One-line:** Attach `TranscriptionJobEnqueuer.enqueue()` to the `_finalizeRecording`
path gated behind `recordingConfiguration.transcribe === true`, completing the
transcription pipeline that exists in the tree but produces no jobs.

**Effort tier:** S (~2h, +150/-0 LOC)

**Why it matters:** `src/recording/TranscriptionJobEnqueuer.js` (318 LOC, untracked in
git status) has a complete DLQ + circuit-breaker + retry implementation but is never
imported by `RecordingManager`. The transcription pipeline is fully documented in the
constitution memory (`transcription_pipeline.md`) and opt-in via `localStorage.lvs:transcribe='1'`
through to `recordingConfiguration.transcribe`. The enqueuer is scaffolded — this is
the last connection wire.

The `RecordingManager._finalizeRecording` path already extracts `webhookProfile.transcribe`
at line 1579 and passes it in the `recording.completed` webhook payload. That is where
the enqueue call should branch off: after `_persistRecord` succeeds (so the
`recordingId` is durable) and before the lifecycle cleanup at the bottom of finalize.

**File-boundary scope:**
- `src/recording/TranscriptionJobEnqueuer.js` — no changes needed (it's complete)
- `src/recording/RecordingManager.js` — `require()` at top + `enqueue()` call in `_finalizeRecording` after `_persistRecord`
- `src/cluster/singletons.js` or `src/app.js` — instantiate `TranscriptionJobEnqueuer` and inject via DI
- `test/transcription-enqueuer.test.js` — already exists (untracked); just commit it
- `test/recording-manager.test.js` — add 3 cases: transcribe=true enqueues, transcribe=false skips, enqueue failure does not fail finalize

**Risk:** Low. The `TranscriptionJobEnqueuer` already has circuit-breaker protection;
a Redis failure in enqueue must not blow up the finalize path (catch + log + metric).
Gate the injection on `TRANSCRIPTION_QUEUE_ENABLED` env var defaulting to `false` in
prod until the Python consumer is deployed.

---

## Pick 4 — Recording crash recovery: `RecordingSessionRegistry` + sweeper

**One-line:** Implement Redis-persisted active-recording leases with a sibling-pod sweeper
that transitions orphaned sessions to `state=failed:incomplete` within 60s of pod death.

**Effort tier:** L (~5h, +450/-0 LOC)

**Why it matters:** A force-killed pod mid-recording currently results in a silently
orphaned ffmpeg process and a recording that never reaches `state=finalized`. No alert
fires, the recording row stays in an ambiguous terminal state, and the operator has no
structured signal to act on. This is the highest-reliability gap in the recording
subsystem.

The AUDIT-WAVE8-RETHINK correctly narrows the realistic acceptance: full re-finalization
is only possible when ffmpeg had already written a completeable container (rare). The
practical deliverable is `state=failed:incomplete` with `{ leaseExpiredAt, lastKnownPodId, arn }`
on the record — operator-actionable, no silent black hole.

**Implementation approach:** Write `RecordingSessionRegistry` as a new file (NOT more
inlining into the 4K-LOC RecordingManager). Pattern mirrors `SingletonManager`'s
`LeasedKVLock` (30s TTL / 10s heartbeat). Sweeper runs as a periodic check in the
same process, leader-elected via the existing `SingletonManager` so only one pod sweeps.

**File-boundary scope:**
- `src/recording/RecordingSessionRegistry.js` — new file (~200 LOC): `registerSession()`, `renewLease()`, `releaseSession()`, `recoverOrphanedSessions()`
- `src/recording/RecordingManager.js` — import registry, call `registerSession` on start, `releaseSession` on finalize/error
- `src/cluster/singletons.js` — add a `recording-sweeper` singleton entry that calls `recoverOrphanedSessions()` on tick
- `test/recording-session-registry.test.js` — new test file (~80 LOC): lease lifecycle, expiry detection, recovery state write
- `src/observability/metrics.js` — add `sfu_recording_crash_recovered_total` counter (outcome label: `failed_incomplete`, `recovered`)

**Risk:** Medium-high. The sweeper must not race with a concurrent `stopRecording()` on
the same pod — guard with a `sweeperClaims` Set that the local pod checks before writing
the `failed:incomplete` state. The `LeasedKVLock` heartbeat path must be tested under a
Redis-unavailable condition to ensure heartbeat failure does not crash the recording
session. Ship behind `RECORDING_CRASH_RECOVERY_ENABLED=false` default for one deploy
cycle.

---

## Pick 5 — Per-ARN QoE histograms + Grafana dashboard (Wave 8 streams 8.5a + 8.6 paired)

**One-line:** Migrate `sfu_stream_jitter_seconds`, `sfu_stream_rtt_seconds`, and
`sfu_stream_packets_lost_total` from per-producer-id Gauges to per-`arn_hash` Histograms
with active-ARN cardinality eviction, and add a per-ARN QoE panel group to the existing
Grafana ConfigMap in `k8s/grafana.yaml`.

**Effort tier:** M (~4h, +300 LOC metrics / +80 LOC Grafana JSON)

**Why it matters:** The current Gauges are keyed by `producer_id` (high cardinality, poor
aggregation). Operators can't answer "what is the p95 RTT for channel X across all its
producers and pods?" — the signal exists only at the producer-id granularity, which
changes on every reconnect. The `arn_hash` label + histogram bucket pattern is already
proven in this codebase (used by `sfu_session_fanout_*`, `sfu_hls_segment_*`). The
cardinality math is safe: 500 active ARNs × 8 series × 3 metrics × 5 pods = 60K series.

**Implementation notes:**
- Ship 8.5a (add new histograms alongside existing Gauges) and 8.6 (dashboard panel)
  together so the dashboard has metrics to visualize on day 1.
- Defer 8.5b (remove old Gauges) to Wave 9 after one week of dashboard validation —
  Grafana panels that still use the old metric names must be updated first.
- Active-ARN eviction: reuse `clearFanoutCounts`-style `histogram.remove({ arn_hash })`
  on room-drain signal (`roomManager.on('roomClosed')`). No separate LRU needed.
- Dashboard: append a new panel group to the existing `grafana-dashboards` ConfigMap
  in `k8s/grafana.yaml`, not a separate file (matching the existing pattern; no new
  ConfigMap mount required).

**File-boundary scope:**
- `src/observability/metrics.js` — add three new `createGuardedHistogram()` calls + eviction hook
- `src/services/qoeCollector.js` — emit to new histograms in addition to (not instead of) old Gauges
- `k8s/grafana.yaml` — append per-ARN QoE panel group to existing ConfigMap data
- `k8s/base/prometheus-rules.yaml` — add recording rule for `sfu_stream_rtt_seconds_p95:arn_hash` alerts
- `test/qoe-collector.test.js` — extend to assert new histogram labels

**Risk:** Low-medium. The dual-emit period (old Gauges + new Histograms) temporarily
doubles the series count for these three metrics (~10K extra series for < 1 week), which
is well within the Prometheus ceiling. The only risk is a typo in the histogram bucket
boundaries causing a miscalibrated alert threshold — review bucket values in PR.

---

## Recommended Sequencing

**Sequence A (parallel-safe, pick 1–3 can run simultaneously):**
1. Pick 1 (security auth-gate) — no dependencies, pure middleware wiring
2. Pick 3 (transcription enqueuer wire-up) — no dependencies on other picks
3. Pick 2 (MeshPipeManager correctness) — no dependencies on other picks

**Sequence B (after Sequence A completes):**
4. Pick 5 (QoE histograms + dashboard) — independent of A but benefits from a clean
   test run confirming metrics baseline before adding new series
5. Pick 4 (recording crash recovery) — longest job; run solo with a full watchdog
   budget; should not be parallelized with other recording-path changes

**Total estimated session time:** ~14h split across picks. Picks 1+2+3 as parallel agents
= ~3h. Picks 4+5 as sequential solo agents = ~9h.

---

## What to Skip / Park

- **8.8 Redis HA (Sentinel):** No Sentinel deployment in `k8s/`. Constitution bans the
  IaC needed to stand one up. Agent-side wiring is ~50 LOC but cannot be tested. File
  hub task with operator sign-off.
- **8.9 OTLP tracing:** No Tempo backend in cluster. `src/middleware/traceContext.js`
  already provides log-correlation equivalent. Park until operator picks a tracing
  backend.
- **8.10 SWIM validation:** SWIM is not implemented in distributed-core at the current
  pin. Drop from Wave 8 scope; upstream-only issue.
- **8.11 F1 cluster validation:** Confirm with operator what "F1" refers to before
  writing a harness. If it is the ConsistentHashRing pubsub, the deliverable is a
  5-pod integration benchmark (1–2h once scoped).
- **NC-3 HLS FS blocking:** Legitimate P1 performance win but lower priority than
  security P0 and recording reliability. Good Wave 9 candidate.
- **NC-5 RecordingManager god-object split:** Wave 9 ADR scope. Document that Pick 4
  should write `RecordingSessionRegistry` as a standalone file (not inline into
  RecordingManager) to avoid making the split harder.

---

_Agent: live-video-streaming. Read-only scan — no code changes applied._
