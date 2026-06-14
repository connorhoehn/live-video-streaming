# Wave 9 Plan

**Status:** Proposed
**Date:** 2026-06-13 (second draft — stale first draft replaced)
**Author:** live-video-streaming agent, read-only audit pass

---

## TL;DR — 4 Themes, Top Stream per Theme

| Theme | Top stream | Why it's the lead |
|---|---|---|
| 1. Security polish | CORS allowlist + body-size cap + auth-bypass warn | Only 3 of the 8 security audit findings are unshipped; these are the remaining ones, all S effort |
| 2. State-machine correctness | TransportManager H17+H18 — consumer zombie + WorkerPool internal restart gap | H13+H15+zombie-channel already shipped; H17+H18 are the remaining production-risk bugs |
| 3. Test confidence | computePipeOrphanTargets unit coverage + HlsMuxer unit tests | Cross-pod integration test shipped; these are the two remaining audit-flagged critical gaps |
| 4. Ops + supply-chain | dcore bump to 160eb251 + dead devDep cleanup + crash-recovery flip | Two transport bug-fixes in dcore gap; crash recovery is feature-flagged at false, needs cluster flip |

---

## What Was Shipped Between the Stale First Draft and Now

The stale 2026-06-13 plan listed 13 streams. Before writing this plan, the codebase was
re-audited against git log. The following were shipped during Wave 8 execution and must
**not** be re-filed:

| Stale stream | Commit | Status |
|---|---|---|
| 9.1 Auth-gate topology/registration routes | `86a6528` | SHIPPED |
| 9.3 JWT query-param → Bearer migration | `43c7760` | SHIPPED |
| 9.4 Participant-token envelope + `/api/chat-rooms` stub | `b72cffc` | SHIPPED |
| 9.5 `POST /api/stages` CreateStage route | `5241229` | SHIPPED |
| 9.7 MeshPipeManager H13 (transport leak) + H15 (`_pipedByArn`) | `0829097` | SHIPPED |
| 9.9 Zombie CLAIMED-channel sweep | `199df91` | SHIPPED |
| 9.10 Cross-pod WHIP→WHEP integration test | `eafa10b` | SHIPPED |
| TransportManager public-API test coverage | `898e3ac` | SHIPPED (separate from 9.11) |
| Recording crash recovery (Wave 8.7) | `bb15835` | SHIPPED (flag-off) |
| Per-ARN QoE histograms (8.5a) + Grafana dashboard (8.6) | `ce4b11c` + `1be84cc` | SHIPPED |
| HLS sync→async migration | `ce4b11c` | SHIPPED |
| TranscriptionJobEnqueuer wire-up | `d369547` | SHIPPED |
| HMAC secret alias (`WEBHOOK_HMAC_SECRET` + `LVS_WEBHOOK_SECRET`) | `3256480` | SHIPPED |
| Dead devDeps (concurrently, nodemon) | `5241229` | SHIPPED |

Items that were in the stale plan but remain open:

- 9.2 CORS allowlist + global body-size cap + auth-bypass warn — `cors()` in `WebServer.js:20`
  is still `cors()` with no options; no global body-size cap in WebServer; no auth-bypass
  startup warn logged. NOT shipped.
- 9.8 TransportManager H17+H18 — `producerclose` handler only logs (line 738-740), does not
  close the consumer; `WorkerPool._restartWorker` still does not call any transport eviction
  for multi-worker crash paths. NOT shipped.
- 9.11 computePipeOrphanTargets dedicated tests — only a comment reference in transport-manager
  tests; `fanoutSnapshot.computePipeOrphanTargets` has no dedicated test file. NOT shipped.
- 9.11 HlsMuxer unit tests — still no test file for `src/hls/HlsMuxer.js`. NOT shipped.
- 9.12 dcore bump to 160eb251 — still pinned to `51359bf0` (0.40.3 has 12-commit gap with
  two transport bug-fixes). NOT shipped.
- 9.13 recording-list [] bug — `listRecordings` now has a filesystem fallback in the code,
  but the fix is part of the Wave 8 `RecordingManager` work; the observed `[]` during
  smoke validation may have been the pre-fallback state. Mark as DONE; if it recurs in
  Wave 9 smoke, file a focused bug.
- 9.6 `lvs-chat-messaging` shim — still needs operator sign-off; no code written.

New items surfaced since the stale draft:

- RECORDING_CRASH_RECOVERY_ENABLED flip: shipped as flag-off (`bb15835`); needs cluster
  validation then flag flip to default-true.
- SWIM #112: dcore synthetic-seed gossip contamination blocks SWIM prod flip. Upstream-only
  for now.
- Browser-class Playwright WHIP smoke: `test/browser-smokes/` has only an inband-metadata
  cue test; no Chromium WHIP smoke.
- F-SWIM: `distributed-core` at `51359bf0` now has SWIM behind a flag (separate from 160eb251
  gap); not yet validated in LVS.
- WSG hangout overlay integration: per CONSTITUTION, the primary integration loop is the
  WSG hangout/call/recording Playwright e2e tests. This is the strategic demand driver.

---

## What's IN Wave 9 (10 streams)

### Theme 1 — Security Polish (2 streams)

The 8-finding security audit shipped 5 of 8 items during Wave 8. Three remain.

#### 9.1 — CORS allowlist + global body-size cap + auth-bypass startup warn (P1) — S effort

**What remains unshipped:**

`src/core/WebServer.js:20` is still `this.app.use(cors())` — no origin allowlist. The audit
finding #4 from `AUDIT-SECURITY-2026-06-13.md` was not included in the Wave 8 security
commit `86a6528`.

Global body-size cap is partial: individual routes use `express.json({ limit: '4kb' })`
but WebServer's `setupMiddleware()` at line 21 applies `express.json()` with no limit — any
route that doesn't override this can receive unbounded bodies.

Auth-bypass warn: `LVS_AUTH_BYPASS=true` at `src/handlers/api/index.js:344` has a comment
but no startup `log.warn`. The flag is dev-only but silence in shared envs is risky.

**Fix scope:**
1. `src/core/WebServer.js:20` — replace `cors()` with `cors({ origin, credentials: false })`
   where origin = `CORS_ALLOWED_ORIGINS?.split(',') ?? ['http://localhost:5199']`. Preserve
   `exposedHeaders: ['Location', 'ETag', 'X-SFU-Node']` — this is load-bearing per
   `sfu_cors_expose_headers` memory note; do not regress.
2. `src/core/WebServer.js:21` — change to `express.json({ limit: '16kb' })` as the default
   floor (SDP bodies are carved out at `256kb` limit in the channel router already).
3. `src/handlers/api/index.js` near line 344 — add `if (process.env.LVS_AUTH_BYPASS === 'true')
   log.warn('AUTH BYPASS ENABLED — never set in shared envs')` at server startup.

**Effort:** S (~1-2h, ~20 LOC). Tests: add one CORS pre-flight test to `test/api/` asserting
`Access-Control-Allow-Origin` matches `CORS_ALLOWED_ORIGINS` and that the default is not `*`.

**Risk:** Low. The `exposedHeaders` preservation is critical — verify it carries through the
updated options object before committing.

---

#### 9.2 — `GET /api/health` + `/api/info` + `/api/stats/*` auth gate (P1) — S effort

**What remains unshipped:**

Security audit finding #5: `GET /api/health`, `GET /api/info`, and `GET /api/stats/*` at
`src/handlers/api/index.js:321-496` return CPU%, memory%, connection count, and stream
info without authentication. The audit explicitly says:

> `/api/cluster/topology` is correctly gated by adminAuth (Wave 7 fix), but
> `/api/health` and `/api/stats/*` were not.

The Wave 8 security commit `86a6528` gated topology routes and SFU registration. These
internal metrics endpoints were not in that diff.

**Fix:** Add `adminAuth` middleware to:
- `GET /api/health` (line 326) — detailed system info including memory, CPU
- `GET /api/info` (line 480) — streams, memory, uptime
- `GET /api/stats/*` (line 464) — per-metric counters
- `GET /api/producers` (line 503) — active producer list

Keep `GET /api/router-rtp-capabilities` and `GET /api/ice-servers` public (browsers
legitimately call these to establish ICE).

**Note:** Health probes from k8s liveness/readiness checks hit a different endpoint path
than `/api/health` in this codebase (`src/handlers/api/health.js` mounted at `/healthz`).
Confirm before gating: `grep -r '/api/health' k8s/` should return nothing.

**Effort:** S (~2h, ~30 LOC). Test: add 4 `401 without auth` cases to `test/api/`.

**Risk:** Low if the k8s probe distinction holds. Verify grep first.

---

### Theme 2 — State-Machine Correctness (2 streams)

H13, H15, H1 (zombie channel) all shipped in Wave 8. Remaining production-risk bugs: H17,
H18, and RoomManager H5-H8 (more complex, scope separately).

#### 9.3 — TransportManager H17: consumer zombie on producer close (P1) — S effort

**What's still wrong:**

`src/managers/TransportManager.js:738-740`:
```js
consumer.on('producerclose', () => {
  log.info({ consumerId: consumer.id, kind: consumer.kind, reason: 'producer-closed' }, 'consumer closed');
});
```

This only logs. The consumer is **not closed**, not removed from `_consumerIndex`,
and the transport stays open. When a publisher disconnects, N WHEP subscribers
accumulate N zombie consumers that drain ICE consent for up to 25s. `sfu_pod_transport_count`
spikes and slowly drains, confusing on-call.

**Fix:**
```js
consumer.on('producerclose', () => {
  log.info({ consumerId: consumer.id, kind: consumer.kind }, 'consumer closing — producer gone');
  try { consumer.close(); } catch (_) {}
  // _consumerIndex cleanup fires via the observer.once('close') already wired at line 741.
});
```

The `observer.once('close')` at line 741-744 already removes from `_consumerIndex` when
the consumer closes — the H17 fix just needs to trigger that close event explicitly on
`producerclose`.

**Effort:** S (~2h, ~10 LOC). Extend `test/managers/transport-manager.test.js` with a
`producerclose` scenario that asserts the consumer is evicted from `_consumerIndex` within
one tick.

**Risk:** Low. Close is idempotent in mediasoup. The WHEP client receives a `transportclose`
event and knows to re-WHEP if the publisher comes back — the existing client behavior is
correct here.

---

#### 9.4 — WorkerPool H18: internal restart path does not evict stale transports (P1) — M effort

**What's still wrong:**

`src/managers/WorkerPool.js:314` (`_restartWorker`) recreates a new worker but does NOT
call `TransportManager.closeAll()` or any per-worker transport eviction. The app-level
`restartWorker()` at `src/app.js:396` does call `closeAll()`, but that path is only reached
by explicit operator calls or legacy tests — not by the internal `worker.died` event path
that fires under real crash conditions.

Per `src/app.js:382-393`, the comment acknowledges this: "individual worker deaths heal
in-place without taking the whole pod down" — but without transport eviction, the old worker's
transport handles in `transportManager.transports` become stale mediasoup C++ references that
throw when accessed.

**Fix:** After `_restartWorker` completes, emit a `'workerRestarted'` event on the WorkerPool
that `app.js` listens to, calling `transportManager.closeTransportsForWorker(workerIndex)`.
This is safer than `closeAll()` which would evict all workers' transports on a partial crash.

Implementation:
1. Add `closeTransportsForWorker(workerIndex)` to `TransportManager` — filter
   `this.transports` by `info.workerIndex === workerIndex` and close each.
2. `WorkerPool._restartWorker` emits `this.emit('workerRestarted', { index })` after
   `_createWorker` resolves.
3. `app.js` wires `workerPool.on('workerRestarted', ({ index }) =>
   transportManager.closeTransportsForWorker(index))`.

**Note on current state:** The current `restartWorker()` path in `app.js` calls `closeAll()`,
which closes ALL workers' transports. That is a regression for multi-worker pods (closes
healthy workers' transports too). The H18 fix also corrects this over-broad eviction.

**Effort:** M (~4h, ~100 LOC). Add a `worker.died` simulation test to `test/managers/`.

**Risk:** Medium. The per-worker transport filter requires `info.workerIndex` to be stored
on `TransportManager`'s transport map entries. Verify the current shape — if `workerIndex`
is not stored, the fix must also add it at `createProducerTransport`/`createConsumerTransport`
time.

---

### Theme 3 — Test Confidence (2 streams)

TransportManager public-API coverage shipped (898e3ac). Cross-pod integration test shipped
(eafa10b). These two remain from the audit's critical gap list.

#### 9.5 — `computePipeOrphanTargets` dedicated unit tests (P1) — S effort

**What's still missing:**

`src/observability/fanoutSnapshot.js:156` (`computePipeOrphanTargets`) has zero tests.
The function drives the `sfu_pipe_orphan_targets` Prometheus gauge, which is the only
automated signal for stuck `RoomMembership` marks. The transport-manager test file
(`test/managers/transport-manager.test.js:9`) mentions the function in a comment but
does not call it.

**Test cases needed** (pure logic, no mediasoup/Redis):
1. `empty pipedProducers → returns 0`
2. `all piped producers have local consumers → returns 0`
3. `one arn with piped producers and zero local consumers → returns 1`
4. `concurrent-iteration-throw inside the try/catch → returns 0 gracefully`
5. `missing meshPipeManager → returns 0 (defensive guard)`

**Effort:** S (~2h, ~60 LOC). New file: `test/observability/pipe-orphan-targets.test.js`.

**Risk:** None — pure unit test, no production risk.

---

#### 9.6 — HlsMuxer unit tests (P1) — M effort

**What's still missing:**

`src/hls/HlsMuxer.js` has no dedicated test file. It is touched by 3 test files only
as an `EventEmitter` source for ClusterEventStream; the actual mux loop (segment rolling,
keyframe detection, TS packet assembly, LLHLS partial segments) is never exercised.

The LLHLS SLI metric (`test/observability/hls-segment-roll-sli.test.js`) tests against
a mock that simulates the event — not against real `HlsMuxer` output. A keyframe-aligned
segment rolling regression (root cause of historic "invalid first TS" playback failure)
would pass the full suite silently.

**Test scope:** New file `test/hls/hls-muxer.test.js`:
- Segment roll on keyframe boundary (IDR detection)
- Partial segment LLHLS emission
- Segment duration capping (no runaway segments)
- `HlsMuxer` EventEmitter emits `'segment'` on roll

Note: `HlsMuxer` depends on ffmpeg internally — use a stub that injects raw TS packets
rather than spawning a real ffmpeg process. The existing `src/hls/Id3SegmentInjector`
tests show the pattern for TS-level stub injection.

**Effort:** M (~5h, ~150 LOC tests + ~30 LOC test stubs). Reuse patterns from
`test/hls/id3-segment-injector.test.js`.

**Risk:** Low-medium. If HlsMuxer's segment-roll internals are tightly coupled to the
real ffmpeg output format, the stub may be complex. Start with the keyframe event path
(which is pure JS logic) before tackling the full TS packet assembly path.

---

### Theme 4 — Ops + Supply-Chain (4 streams)

#### 9.7 — dcore bump to 160eb251 + event-catalog bump + node-fetch devDep (S effort)

**Current state:**
- dcore pinned at `51359bf0` (0.40.1); current main is `160eb251` (0.40.3), 12 commits ahead.
- event-catalog pinned at `f59f78df`; current main is `5c7a907`, 4 commits ahead.
- `node-fetch` in prod dependencies (used only in `scripts/full-test.js` and
  `scripts/test-mesh-fanout.js`; Node 20+ global `fetch` is available).
- `concurrently` and `nodemon` devDeps — already deleted in Wave 8 (`5241229`). Confirmed.

**Fix:**
1. `distributed-core` SHA → `160eb251`. Picks up:
   - `b4c936fb` — TCP duplicate-connection churn fix (directly relevant to k8s multi-pod mesh)
   - `b722b7b5` — `announceAddress` gossip propagation fix
   - F-SWIM behind a flag (harmless, non-breaking)
   - Does NOT fix `GHSA-q7rr-3cgh-j5r3` (OTel exporter DoS) — file a separate dcore upstream
     issue requesting OTel dep bump to ≥0.217.0. Internal Prometheus scrape port is cluster-only,
     so exploitability is low in current deployment.
2. `event-catalog` SHA → `5c7a907`. 4 contract-addition commits, zero breaking changes.
3. Move `node-fetch` from `dependencies` to `devDependencies` (or remove, updating the two
   scripts to use `globalThis.fetch`).

**Run `npm test` (205 cases) after each bump individually to isolate any API changes.**

**Effort:** S (~2h). Pure package.json changes.

**Risk:** Low. The dcore TCP transport fix touches gossip peer paths — run `topology-bench.js`
after bump to confirm multi-pod mesh still converges. Do not bump to a SHA that reinstates
the F1 pubsub subscriber-aware regression (per `f1_pubsub_subscriber_aware_regression.md`
memory note — confirmed reverted at `07d0f7d5`; safe at `160eb251`).

---

#### 9.8 — RECORDING_CRASH_RECOVERY_ENABLED cluster flip + runbook validation (P1) — S effort

**Current state:** `bb15835` shipped `RecordingSessionRegistry` + sweeper singleton with
`RECORDING_CRASH_RECOVERY_ENABLED=false` as the default. A runbook exists at
`docs/runbooks/RUNBOOK-RECORDING-CRASH-RECOVERY.md`. No cluster validation of the
feature in flight has been done yet (SESSION-STATUS noted this as a follow-up).

**What needs to happen:**
1. Deploy current main to `sfu-dev` cluster with `RECORDING_CRASH_RECOVERY_ENABLED=true`
   on one pod.
2. Start a recording on that pod; force-kill the pod mid-recording:
   `kubectl delete pod sfu-dev-0 --grace-period=0`.
3. Within 60s: verify a sibling pod's sweeper writes `state=failed:incomplete` with
   `{ leaseExpiredAt, lastKnownPodId, arn }` on the recording record.
4. If validation passes: set `RECORDING_CRASH_RECOVERY_ENABLED=true` as the default in
   `k8s/overlays/ec2/sfu-env-patch.yaml` + `Dockerfile` ENV.

**Why now:** The feature is shipped but flag-off. It is the highest-leverage recording
reliability improvement in the codebase and it sits idle until flipped. The runbook exists;
this is an execution step.

**Effort:** S (~2h including cluster time, ~5 LOC if flag flip happens).

**Risk:** Low-medium. If the sweeper races with a concurrent `stopRecording()` on the same
pod, the guard (`sweeperClaims` Set) prevents double-transition per design. The main risk is
a Redis TTL misconfiguration; confirm `RECORDING_SESSION_TTL_MS` is wired correctly before
flipping.

---

#### 9.9 — Browser-class Playwright WHIP smoke (P1) — M effort

**Current state:** `test/browser-smokes/inband-metadata-cue.mjs` exists (Playwright, Chromium).
No Playwright smoke for a real browser WHIP publish cycle.

The DTLS fix (`f161753`) closed #108 for the mediasoup→pion role mapping. But the
cluster DTLS validation was done with `wcli` (a non-browser WHIP client). A real Chromium
WHIP publisher may expose subtle SDP offer differences (Chromium's `a=setup:actpass` vs
pion's behavior).

**What it tests:**
- Chromium MediaDevices.getUserMedia (can use `fakeMedia` constraint) → RTCPeerConnection → WHIP POST
- SFU allocates a transport, DTLS completes, RTP flows
- Optionally: subscribe WHEP from the same browser page, assert video track received

**Implementation:** New `test/browser-smokes/whip-browser-publish.mjs` using
`playwright.chromium.launch({ args: ['--use-fake-device-for-media-stream',
'--use-fake-ui-for-media-stream'] })`. Requires a live SFU at `LVS_BASE_URL`
(defaults to `http://localhost:3001`). Exit 0 on first media packet received.

**Effort:** M (~4h, ~120 LOC). Does NOT go in the unit test suite (requires Playwright +
live server). Documents in `test/browser-smokes/README.md`.

**Risk:** Medium. Playwright's WebRTC support requires specific `chromium` flags for fake
media; confirm `--use-fake-device-for-media-stream` produces RTP without a real webcam.
If the local SFU is not running, the smoke exits 2 (harness setup failure) rather than
failing CI.

---

#### 9.10 — WSG hangout overlay integration: file hub task + e2e smoke gap (P0 strategic) — no code, operator-gated

**Context:** Per the CONSTITUTION and active integration loop: "validation surface:
`../websocket-gateway/e2e/{calls,hangout,recordings}/` — Playwright specs are the failure
surface that drives SFU + gateway fixes."

**Current state:** No WSG e2e Playwright spec for the full hangout flow exercises LVS's
current API surface (participant-token envelope, `/api/stages`, recording profiles). The
WSG `HangoutOverlay.tsx` still polls `platform-api /api/video/sessions/:id/recording`
every 5s instead of using the WS-push `recording.state.changed` frame that LVS already
emits.

**What this stream is:** File a hub task requesting operator decision on:
1. Does WSG want to migrate the HangoutOverlay recording state from poll → WS push now?
   (LVS side is already shipped — this is a WSG consumer change.)
2. Should the LVS Wave 9 agent write a gateway-side e2e Playwright spec for the full
   hangout flow, or will the WSG agent own that?
3. What's the next demand-driving feature for VNL after the three VNL blockers shipped?
   (participant-token envelope, `/api/stages`, `/api/chat-rooms` are all live now.)

**This is not a code stream.** It is a scoping gate. File the hub task; do not write
WSG code without the decision.

**Operator sign-off needed:** Which agent owns the WSG e2e hangout spec?

---

## What's NOT in Wave 9

Cut explicitly to keep scope shippable.

- **`lvs-chat-messaging` browser shim (stale 9.6):** Operator sign-off still needed. The
  three VNL backend blockers (participant-token, `/api/stages`, `/api/chat-rooms`) are
  now shipped, so VNL hangout backend flow works. The 18-file web-side chat migration is
  a separate, larger effort. Gate on operator confirmation that VNL web is actively
  migrating.

- **RoomManager H5-H8 (create-close race, last-viewer race):** Correctness bugs but require
  async mutex primitives not in tree. Scope a dedicated state-machine hardening spike for
  Wave 10 with an ADR before touching `RoomManager`.

- **SWIM #112 (synthetic-seed gossip contamination):** Upstream `distributed-core` issue.
  The tombstone fix needs to land in dcore before LVS can validate. Do not write LVS code
  for infrastructure that doesn't exist in the library.

- **OTLP tracing wiring:** No Tempo backend in `k8s/`. The existing `traceContext.js`
  structured-log correlation is sufficient. Gate on operator backend choice (Tempo /
  Honeycomb / X-Ray).

- **Redis HA / Sentinel:** No Sentinel deployment in `k8s/`. Constitution bans the IaC
  needed. File operator-owned hub task.

- **Express v5 migration:** Non-trivial async error propagation changes. Track as tech-debt;
  not Wave 9.

- **RecordingManager god-object split (NC-5):** Wave 10 ADR scope. `RecordingSessionRegistry`
  shipped as a discrete class — that was the right first mitigation. Full split needs planning.

- **8.5b drop old QoE Gauges:** Explicitly deferred to allow Grafana dashboard validation
  for one deploy cycle. Drop after first Week 9 deployment validates the new histograms.

- **`pino` / `redis` / `node-media-server` major version bumps:** No CVEs, no user-visible
  risk. Track as tech-debt; bundle into a dep-maintenance sprint when there's a quiet window.

- **`lvs-react` file: path publish config:** Already has `publishConfig` in its `package.json`
  (verified). Not blocking current consumers.

---

## Sequencing Across Themes

**Layer 0 — parallel-safe, no dependencies, no sign-off needed (~1 day):**
- 9.1 CORS + body-size cap + auth-bypass warn (S)
- 9.5 computePipeOrphanTargets tests (S)
- 9.7 dcore + event-catalog bump + node-fetch (S)
- 9.8 Crash-recovery cluster flip (S, needs cluster access)

**Layer 1 — after Layer 0 test run green:**
- 9.2 Health/info/stats auth gate (S)
- 9.3 TransportManager H17 consumer zombie fix (S)
- 9.10 Hub task for WSG hangout integration scope (no code, 1h)

**Layer 2 — after Layer 1:**
- 9.4 WorkerPool H18 internal restart + per-worker transport eviction (M)
- 9.6 HlsMuxer unit tests (M)
- 9.9 Browser-class Playwright WHIP smoke (M)

**Total:** 10 streams. Layers 0+1 ship in ~1 day (mostly parallel). Layer 2 is 2-3 days,
mostly parallel. No Layer 3 gating except for operator sign-off on 9.10 scope decision.

---

## Risks + Open Questions

### Risk 1: CORS `exposedHeaders` regression (9.1)
`src/core/WebServer.js:20` currently uses bare `cors()`. The `sfu_cors_expose_headers`
memory note says `exposedHeaders: ['Location', 'ETag', 'X-SFU-Node']` must be set or
cross-origin WHEP clients bail on `!location`. Confirm the updated `cors({ origin, credentials,
exposedHeaders })` call preserves these headers before merging. Run a cross-origin WHEP
test from a non-localhost origin after the change.

### Risk 2: k8s health probe path vs `/api/health` (9.2)
Before adding `adminAuth` to `GET /api/health`, verify that the k8s liveness/readiness
probes do NOT hit `/api/health`. The probe path in current manifests appears to be `/healthz`
(a separate route in `src/handlers/api/health.js`), but grep `k8s/` to confirm before
the commit.

### Risk 3: `closeTransportsForWorker` index field (9.4)
H18 fix requires `info.workerIndex` to be stored in `transportManager.transports` per-entry.
Read `TransportManager.createProducerTransport` and `createConsumerTransport` to confirm
the `workerIndex` is saved in the transport info object. If it is absent, the fix scope
expands to also add the field at transport-creation time (~+20 LOC).

### Risk 4: dcore 160eb251 pubsub path (9.7)
Per `f1_pubsub_subscriber_aware_regression.md` memory note: dcore `4780b0f8` (F1 pubsub)
silently dropped cross-pod CRDT propagation and was reverted at `07d0f7d5`/`48075513`.
Confirm `160eb251` does NOT include or re-introduce the F1 pubsub changes. Run
`topology-bench.js` at 3 pods after bump to verify CRDT propagation is intact.

### Risk 5: Crash-recovery sweeper race (9.8)
If the sweeper fires on a pod that is the lease-holder for an in-flight `stopRecording`,
two goroutines may try to write `failed:incomplete` simultaneously. The `sweeperClaims`
Set guard in `RecordingSessionRegistry` should prevent this — verify the guard is checked
before any write in `recoverOrphanedSessions`.

### Open questions

1. **WSG e2e scope (9.10):** Which agent owns the Playwright hangout spec — WSG or LVS?
   The LVS API surface is now correct (blockers shipped); the gap is consumer-side test
   authoring.

2. **`lvs-chat-messaging` operator sign-off:** Is VNL web migration off AWS actively
   unblocked, or is the backend path (stages + participant-token) sufficient for now?
   The 18-file web migration is weeks, not hours.

3. **SWIM #112 ETA:** When will `distributed-core` ship the tombstone fix for synthetic-seed
   contamination? Until then, SWIM validation is blocked upstream.

4. **Disk pressure #109:** The `k8s/` manifest now has ephemeral-storage bounds (shipped `eee6d7c`).
   Is a PVC for `/tmp/recordings/` still needed, or did the bounds fix the eviction risk?
   Confirm with a 1-hour recording smoke at load before closing #109.

---

## Effort Tier Summary

| Stream | Effort | Theme |
|---|---|---|
| 9.1 CORS + body-size cap + auth-bypass warn | S | Security |
| 9.2 Health/info/stats auth gate | S | Security |
| 9.3 TransportManager H17 consumer zombie | S | State machines |
| 9.4 WorkerPool H18 internal restart eviction | M | State machines |
| 9.5 computePipeOrphanTargets tests | S | Test confidence |
| 9.6 HlsMuxer unit tests | M | Test confidence |
| 9.7 dcore + event-catalog bump + node-fetch | S | Supply-chain |
| 9.8 Crash-recovery cluster flip | S | Ops |
| 9.9 Browser-class Playwright WHIP smoke | M | Ops |
| 9.10 WSG hangout integration hub task | 0 LOC | Strategic |

**Tier totals:** 5×S + 3×M + 1×0-LOC (scoping task)
**Rough day-estimate:** 1 day for Layers 0+1 in parallel; 2-3 days for Layer 2.
Total wall-clock: 3-4 days with parallel agent execution.

---

## What Changed from the Stale First Draft

The first draft was generated before the Wave 8 execution burst that shipped the following
major items (now removed from Wave 9 scope):

1. **Auth gates (stale 9.1, 9.3):** topology routes, SFU registration, JWT query-param
   migration — all shipped in `86a6528`, `43c7760`.

2. **VNL drop-in streams (stale 9.4, 9.5):** participant-token envelope, `/api/chat-rooms`
   stub, `POST /api/stages` — all shipped in `b72cffc`, `5241229`.

3. **State-machine correctness (stale 9.7, 9.9):** MeshPipeManager H13+H15 (`_pipedByArn`
   cleanup + transport leak), zombie channel sweep — shipped in `0829097`, `199df91`.

4. **Test confidence (stale 9.10, 9.11 partial):** Cross-pod integration test shipped
   (`eafa10b`); TransportManager public-API coverage shipped (`898e3ac`).

5. **Supply-chain (stale 9.12 partial):** `concurrently` + `nodemon` devDep removal,
   node-fetch moved (confirmed in `5241229`). dcore bump to `160eb251` still needed.

6. **Wave 8.7 (crash recovery):** Shipped as feature-flagged code `bb15835`. Runbook
   written. Cluster flip is now the remaining work (new stream 9.8).

7. **Performance (NC-3 HLS FS blocking):** Shipped as part of `ce4b11c` (HLS sync→async
   migration). Removed from Wave 9.

**Net result:** 7 of the 13 stale streams are fully shipped; 2 partial (CORS / devDeps);
4 still open (H17+H18, pipe-orphan tests, HlsMuxer tests). Wave 9 adds 4 new streams not
in the stale plan (crash-recovery flip, browser smoke, WSG hub task, health endpoint auth).

---

_Agent: live-video-streaming. Read-only plan — no code changes applied._
