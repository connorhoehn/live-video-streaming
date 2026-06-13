# Session Status — 2026-06-13

End-of-burst snapshot. Cluster `sfu-dev` (3 pods) currently on
`wave6-fix19`; `wave6-fix20` building with Wave 8.7 baked in.

## What shipped (LVS main)

### Wave 8 H2 — 5 audit-driven P0 fixes (parallel agents)
- `86a6528` auth-gate cluster topology + SFU registration routes
- `b72cffc` IVS participant-token envelope + `/api/chat-rooms` stub
- `43c7760` JWT query→Bearer migration + deprecation gate
- `199df91` zombie CLAIMED-channel sweeper (60s timeout)
- `0829097` mesh leak fixes (`_pipedByArn` cleanup + PipeTransport close on timeout)

### Wave 8 H3 — 10 audit-driven bigger ships
- `5241229` IVS `POST /api/stages` + dep cleanup (concurrently/nodemon/node-fetch)
- `898e3ac` TransportManager public-API test coverage (50 tests)
- `eafa10b` cross-pod WHIP→WHEP integration test (10 tests, closes Audit-8 #1)
- `ee29158` perf wins: prebuilt chat WS error buffers + alive-set Set lookup
- `813d8d7` dead-code cleanup top-5 (~750 LOC reclaimed)
- `3256480` HMAC env var alias (`LVS_WEBHOOK_SECRET` + `WEBHOOK_HMAC_SECRET`)
- `3fd251c` README refresh + `docs/runbooks/INDEX.md` (13 runbooks indexed)
- `8611f1c` `/api/recordings/:id/composed-url-current` (cross-repo drift #3)
- dcore `84a5c6f2` ARCHITECTURE.md refresh

### Wave 8 H4 — 5 stragglers + H3 follow-ups
- `1be84cc` per-ARN QoE Grafana dashboard (7 panels, ConfigMap hot-reload)
- `5e5a8bb` test triage — all 8 previously-failing tests now pass
- `ce4b11c` HLS sync→async migration + per-ARN QoE histograms with LRU eviction
- `d349cea` TransportManager BUG-1+BUG-2 fix (single-ownership teardown + count helpers)

### Smoke + cluster diagnostics
- `0ba4cd6` 1-peer cluster smoke harness wired (#48 closed)
  - 2 follow-ups filed: #108 (DTLS handshake fails 218ms after ICE), #109 (disk pressure)
- `30d071c` DTLS investigation: pion-race hypothesis disproven (v3.0.11 same failure)

### F-SWIM (#98 closure + #112 surfaced)
- dcore `8995c9dc` wire `transport.seedNodes` → `SwimFailureDetector` + 4 new tests
- dcore `06b7d662` un-skip integration tests — 1 passed, 3 re-skipped
- Surfaced #112: synthetic-seed gossip contamination blocks SWIM prod flip

### Metrics-engine Phase 1
- dcore `93fb8383` ships `arnHash` + `closedSet` + `CardinalityGuard` + `BUCKETS`
- LVS `8dfd7b0` bumps dcore pin
- LVS `d3b7417` migrates `metrics.js` (-50 LOC)

### Metrics-engine Phase 2
- LVS `ed20795` (H2-A) adopt `closedSet` — 18 validators migrated, -21 LOC
- dcore `51359bf0` (H2-B) `createGuardedHistogram` factory (115 LOC, 25 tests)
- LVS `1342abd` adopt factory with single-guard pattern

### Transcription pipeline
- `d369547` wire `TranscriptionJobEnqueuer` (already-built 318 LOC) into `RecordingManager._finalizeRecording` — DLQ + circuit breaker live

### Recording crash recovery (Wave 8 Stream 8.7)
- `bb15835` ships `RecordingSessionRegistry` + `recording-sweeper` singleton
- 60s MTTR claim, feature-flagged `RECORDING_CRASH_RECOVERY_ENABLED=false`
- 1050 LOC across 5 new files; 40 new tests
- Needs runbook (`docs/runbooks/RUNBOOK-RECORDING-CRASH-RECOVERY.md`)

## Cluster state

- 3 sfu pods on `wave6-fix19` (fix20 in build, will bake 8.7)
- Test suite: 205 pass, 0 fail
- dcore pin: `github:connorhoehn/distributed-core#51359bf0`
- Smoke harness validated: ICE works end-to-end but DTLS fails 218ms after connected

## Open follow-ups

| ID | Title | Severity | Notes |
|---|---|---|---|
| #108 | DTLS handshake fails for Pion WHIP publishers | P0 | 218ms post-ICE; pion-race hypothesis disproven. Next: tcpdump + Chromium comparison |
| #109 | Cluster disk pressure evicts SFU pods | P1 | `/tmp/recordings/` + HLS + thumbnails saturate ephemeral storage. Fix: PVC or higher node budget |
| #112 | F-SWIM synthetic-seed gossip contamination | P1 | Blocks SWIM prod flip. Fix: tombstone synthetic IDs on promotion to real peer IDs |

## Audit doc + design artifacts written

- `.agent/AUDIT-{DEADCODE,SECURITY,PERFORMANCE,CROSS-REPO,STATE-MACHINES,DOCS,WAVE8-RETHINK,TEST-COVERAGE,DEPS,IVS-GAPS}-2026-06-13.md` (10 audit files)
- `.agent/WAVE-8-PLAN.md`
- `.agent/SMOKE-1PEER-CLUSTER-2026-06-13.md`
- `.agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md`
- `.agent/METRICS-ENGINE-DESIGN-2026-06-13.md`
- `.agent/METRICS-ENGINE-PHASE2-2026-06-13.md`
- `.agent/NEXT-WAVE-RECOMMENDATIONS-2026-06-13.md`

## Suggested next sessions

1. **Validate Wave 8.7 crash recovery in cluster** — flip `RECORDING_CRASH_RECOVERY_ENABLED=true` on one pod, kill it mid-recording, observe sweeper adoption on a sibling. Ship the runbook.
2. **DTLS round 2** — tcpdump the handshake + Chromium WHIP comparison
3. **Fix #112** — tombstone SWIM synthetic IDs to unblock SWIM prod flip
4. **Phase 2 H2-C** — `metricsMiddleware()` unification across LVS/WSG/platform-api (deferred for operator decision on prom-client adoption)
5. **Disk pressure (#109)** — move recordings to a PVC or raise node ephemeral budget
