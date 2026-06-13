# Dead Code + Cleanup Audit — 2026-06-13

## TL;DR

- **20 internal test-helper constants** exported but unused in production code (safe deletes)
- **~800 LOC** in 3 potential module cleanup targets (metrics-prom/bridge/cluster-metrics duplication patterns)
- **9 rarely-changed source files** touched only once in git history (legacy/stale code candidates)
- **3 stashed experiments** rotting in git stash (review for context loss)
- **120+ conditional skip gates** in tests (mostly legitimate feature-flag blocks, not stale)

**Reclaim estimate:** 150-250 LOC via safe deletes + 400-600 LOC via module consolidation = **550-850 total**.

---

## Per-Finding Table

| File:Line | What's Dead | Est. LOC | Risk | Notes |
|-----------|-----------|---------|------|-------|
| `src/recording/TranscriptionJobEnqueuer.js:316-321` | Exported test constants (BREAKER_OPEN, BREAKER_HALF_OPEN, BREAKER_CLOSED, DEFAULT_BACKOFF_MS, DEFAULT_MAX_ATTEMPTS, TRANSCRIPTION_JOBS) | 6 | **Low** | Only used in test harnesses via `require()`; public API is the class itself. Safe to inline into tests or mark `_private`. |
| `src/recording/TranscriptionJobEnqueuer.js:43` | Exported `TRANSCRIPTION_JOBS` constant | 1 | **Low** | Same as above—test helper that rides module.exports. |
| `src/managers/ProducerReaper.js` | Exported constants STUCK_FOR_MS, TICK_INTERVAL_MS | 2 | **Low** | Test tuning knobs; verify no external callers before removing. |
| `src/workers/recording-gc.js:*` | Exported CHECKPOINT_KEY, DEFAULT_TTL_DAYS | 2 | **Low** | Internal test scaffolding; migration to private `_` prefix recommended. |
| `src/cluster/RoomMembership.js:*` | Exported DEFAULT_SWEEP_INTERVAL_MS | 1 | **Low** | Test fixture constant; no production usage detected. |
| `src/cluster/ChannelRouter.js:*` | Exported _constants object | 1-5 | **Low** | Underscore-prefixed; debug only, safe removal. |
| `src/cluster/RedisLeaseStore.js:*` | Exported _scripts object | 1-10 | **Low** | Underscore-prefixed test internals; remove if no external harnesses use. |
| `src/chat/ChatHub.js:*` | Exported BUS_NAMESPACE constant | 1 | **Low** | Never referenced in test suite; cleanup candidate. |
| `src/api/cluster/snapshot.js:*` | Exported STATUS_NUM_TO_STR | 1 | **Low** | Likely superseded by inline mapping; check migration path. |
| `src/api/channels/producers.js:*` | Exported _buildReadiness, _findAllProducers | 20-30 | **Med** | Private helpers (underscore-prefixed); verify test imports before removal. |
| `src/api/admin/cleanup.js:*` | Exported bindCleanup | 10 | **Low** | Unused in app.js or handlers; replaced by direct inline handler? |
| `src/services/accountLimits.js:*` | Exported _pickRedis | 5-10 | **Low** | Internal helper; verify no external test dependency. |
| `src/services/webhookDispatcher.js:*` | Exported postRaw | 10-20 | **Med** | Legacy API; check if replaced by higher-level post() method. |
| Middleware duplication: `metrics-prom.js` vs. `metrics.js` vs. `cluster-metrics.js` | 3 nearly identical Prometheus registry adapters with overlapping registry fallback logic | 300-400 | **High** | Two files define same stub pattern; consolidate into shared `_promStub.js` helper. PR #1490 deleted one; these regrew. |
| Git stash @{0}: `lvs-react visibility-recovery` | 1 WIP commit (vision/scope unclear) | ~100 | **Med** | Check if shipped or superseded; if neither, consider archival docs. |
| Git stash @{1}: `RebalancePolicy import probe` | Reference-only broken stub (0.39.0 API incompatibility) | ~50 | **Low** | Explicitly documented as "keep as reference"; safe to document in a migration guide instead. |
| Git stash @{2}: `WHIP-authoritative WIP` | 70% complete prior session (~300 LOC estimated) | ~300 | **Low** | Explicitly superseded by newer claim; archive to a PR reference doc if needed. |
| `test/e2e/webrtc-flow.spec.js:*` | E2E test with environment gate (`test.skip(!process.env.CI, ...)`) | N/A | **N/A** | Intentional; CI-only test. Not dead code. |

---

## Modules >1000 LOC That Grew Without Clear Abstraction

| Module | Files | Combined LOC | Concern | Recommendation |
|--------|-------|------|---------|---|
| `src/recording/` | RecordingManager.js (4K), RecordingRepair.js (124), TranscriptionJobEnqueuer.js (321), others | 6K+ | RecordingManager became a "god object"; no clear separation between lifecycle, integrity, upload-retry, profiling | Split RecordingManager into Producer (RTP ingestion) + SegmentUploader (S3 fanout) + IntegrityRepair subsystem. Stitch via event bus. |
| `src/cluster/` | ChannelRouter (1.4K), RoomMembership (456), metrics-prom (509), metrics-bridge (77) | 2.5K+ cluster/scheduling logic | Overlapping membership + routing concerns; no clear "who owns what" abstraction | Consolidate ChannelRouter intent (placement) vs. RoomMembership (occupancy tracking) — decide whether routing follows occupancy or vice versa. |
| `src/api/channels/` | index.js (2K), whep.js (1.2K), whip.js (implicit), pickoff.js (462) | 3.6K+ | Endpoint definitions mixed with request validation + streaming logic | Migrate to a route-table pattern: `{ method, path, validationSchema, handler }[]` so each endpoint is 30-50 LOC, not 200. |

---

## Stale / Rarely-Changed Files (touched 1–2× in git history)

These files may be stable (mission-critical, set-and-forget) or dead (orphaned after refactors). **Verification needed:**

| File | Last touched | Reason | Safe? |
|------|------|--------|-------|
| `src/middleware/cognito-auth.js` | 1 commit | Likely stable feature (Cognito integration); verify if route still imports | **Yes** |
| `src/middleware/idempotency.js` | 1 commit | Idempotency guard for retryable ops; unused? Check if header parsing still active | **Maybe** — grep for X-Idempotency-Key |
| `src/middleware/traceContext.js` | 1 commit | W3C traceparent propagation; seems essential | **Yes** |
| `src/recording/FfmpegReadySignal.js` | 1 commit | Synchronization primitive for ffmpeg startup; check if DirectConsumerToUdp still uses | **Verify** |
| `src/recording/DirectConsumerToUdp.js` | 1 commit | ADR-001 capture path; verify if all RecordingManager.startRecording paths use | **Verify** |
| `src/diagnostics/transportHealthLog.js` | 1 commit | Debug-only logging; verify if tied to startup.on or can be removed | **Maybe** |
| `src/utils/freeUdpPort.js` | 1 commit | Port allocation utility; check if still used by recording+ffmpeg or replaced | **Verify** |
| `src/services/signaling-proxy.js` | 1 commit | WHEP proxy path; verify if cloud-hosted WHEP replaced this | **Verify** |
| `src/workers/denyListWatcher.js` | 1 commit | Deny-list sync worker; verify if still on startup chain or superseded | **Verify** |

---

## Top-5 Quick Deletes (High-Confidence, ≤30 min each)

### 1. **Unexported test-helper constants** (10 min)
**Files:** `src/recording/TranscriptionJobEnqueuer.js`, `src/managers/ProducerReaper.js`, `src/workers/recording-gc.js`
**Action:** Replace module.exports lines with JSDoc `@private` or move exports into test-only `_test.js` files; remove public export.
**LOC saved:** 15-25
**Risk:** Low (grep for usage in test/ to confirm no undeclared external test deps)

### 2. **Consolidate Prometheus stub boilerplate** (15 min)
**Files:** `src/observability/metrics.js:32-53`, `src/cluster/metrics-prom.js:33-62`, `src/observability/cluster-metrics.js:25-42`
**Action:** Extract the identical `try/catch { require('prom-client'); } catch (_) { stub = ... }` block into a shared `src/observability/_promClientStub.js` helper; all three files `require()` it.
**LOC saved:** 60-80
**Risk:** Low (pure refactor, behavior identical)

### 3. **Clean up unused API handler exports** (5 min)
**File:** `src/api/admin/cleanup.js`
**Action:** If `bindCleanup` is not used, remove it; keep only the default export or a named function that handlers/index.js actually imports.
**LOC saved:** 10-15
**Risk:** Low (verify no external test harness depends on named export)

### 4. **Archive stashed experiments to a decision log** (10 min)
**Files:** `.git/refs/stash` (stash @{0}, @{1}, @{2})
**Action:** Create `.agent/STASH-ARCHIVE-2026-06-13.md` with:
  - stash @{2}: "WHIP-authoritative WIP — superseded by hub#XXX, keep reference"
  - stash @{1}: "RebalancePolicy probe — API incompatibility doc, for migration guide"
  - stash @{0}: "lvs-react visibility refactor — check if shipped in ui/src/App.tsx"
Then `git stash drop`, updating the archive to point to the dropped hash for history.
**LOC saved:** Cleanup + documentation (no code deleted, just organized)
**Risk:** Low (stash is already orphaned; archive + drop is safe)

### 5. **Migrate private test-tuning constants to _test.js pattern** (20 min)
**Files:** `src/cluster/RoomMembership.js`, `src/cluster/ChannelRouter.js`, `src/cluster/RedisLeaseStore.js`, `src/chat/ChatHub.js`
**Action:** Move underscore-prefixed or test-only exports (`_constants`, `DEFAULT_SWEEP_INTERVAL_MS`, etc.) to a `ClassName.test-helpers.js` companion file; source file imports from it only if internal logic needs the constant, tests import directly.
**LOC saved:** 20-30
**Risk:** Low (organized encapsulation; tests change minimally)

---

## Code Quality Patterns Already Addressed

- ✅ **Dead endpoint handlers:** PR #1490 deleted `/api/handlers/api/signaling.js` (130 LOC)
- ✅ **Legacy mesh paths:** Commit 7956a44 cleaned `/api/pipe-transports/*` (8 files, ~400 LOC)
- ✅ **Superseded singleton patterns:** Commit bb0b1cb deleted RedisSingletonLock in favor of distributed-core primitives
- ✅ **Feature flags:** USE_DISTRIBUTED_CORE and USE_DCORE_PEER_MESSAGING cleanups completed

---

## Migration Paths (Not urgent, but queued)

1. **Consolidate metrics registries** (Phase 2 of dcore migration)
   - Currently: `metrics.js` (legacy Prometheus), `metrics-prom.js` (dcore adapter), `cluster-metrics.js` (new dcore gauges)
   - Goal: Single `src/observability/MetricsRegistry.js` that dcore kernel and legacy SFU code both consume
   - Effort: 2-3 PR, low risk (tests exist)

2. **Refactor RecordingManager into subsystems** (Backlog, not 2026Q3)
   - Split recording pipeline into Producer (RTP), Uploader (S3/local), Repair (integrity), Transcription (Job-enqueueing)
   - Currently 4K LOC in one class; will become 4 classes of 500-800 LOC each

3. **Endpoint route-table migration** (Low priority, tech debt)
   - `/api/channels/index.js` is 2K lines of route definitions + inline handlers
   - Create a declarative route registry so each endpoint is a data entry, not a function that spans 50-150 lines

