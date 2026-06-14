# Session Status — 2026-06-13 (extended burst)

End-of-day snapshot after multiple 3-hour autonomous bursts. Cluster
`sfu-dev` was paused mid-session (nodes cordoned). Most recent deployed
image: `wave6-fix22`. Latest source: `c9b386c` (head). dcore pinned at
`d877851f` (v0.41.0).

## Headline wins

- **1-peer cluster smoke GREEN end-to-end** — DTLS root-cause fix (#108
  closed at `f161753`): WHIP setup→role mapping was inverted, mediasoup
  sent the first ClientHello, OpenSSL emitted FATAL UnexpectedMessage at
  t+218ms.
- **Multi-viewer + recording + HLS all validated** through the NLB.
- **Recording-list [] bug found and fixed** (`6243480`) — single-publisher
  recordings were being deleted by a faulty `hasZeroTracks` prune gate;
  every single-publisher recording made by this codebase was vanishing.
- **F-SWIM at scale validated** — dcore N=20 bench p95=1029ms (vs 1500ms
  acceptance), unblocking prod flip; #112 synthetic-seed contamination
  tombstoned (1498fe56).

## All ships, chronological

### Wave 8 H2/H3/H4 (Wave 8 audit-driven, ~25 commits)

Auth gates, IVS envelopes, JWT migration, zombie sweeper, mesh leaks,
`/api/stages`, TransportManager test coverage, cross-pod integration
test, perf wins, dead-code cleanup, HMAC env alias, README + runbooks
INDEX, composedUrl endpoint, dep cleanup, dcore ARCHITECTURE refresh,
per-ARN QoE histograms + dashboard, test triage, HLS sync→async,
TransportManager BUG-1/BUG-2.

### Cluster validation post-fixes (today)

- Smoke harness wired (`0ba4cd6`, #48 closed)
- DTLS root-cause + fix (`30d071c` investigation, `f161753` fix, `1ec8a83`
  deploy wave6-fix21 — first GREEN smoke through NLB)
- Recording validated: 524KB H264 mp4, ffprobe-playable
- HLS validated: m3u8 + .ts segments
- Multi-viewer fanout: 2 concurrent WHEP each got 109 RTP packets

### Metrics-engine integration

- Phase 1: dcore @ `93fb8383` — arnHash, closedSet, CardinalityGuard, BUCKETS
- Phase 1 LVS migration: `d3b7417`
- Phase 2 H2-A: closedSet adoption (`ed20795`, 18 validators, -21 LOC)
- Phase 2 H2-B: createGuardedHistogram factory + LVS adopt (dcore
  `51359bf0`, LVS `1342abd`)
- Phase 2 H2-C: metricsMiddleware LVS-side (`bb13432`)

### F-SWIM hardening

- #98: seedAddresses wiring (dcore `8995c9dc`)
- Integration tests un-skip (dcore `06b7d662`)
- #112: synthetic-seed tombstoning (dcore `1498fe56`)
- N=20 convergence bench (dcore `d877851f`)

### Wave 8.7 recording crash recovery

- Initial ship (`bb15835`) — RecordingSessionRegistry + sweeper + counter
- Runbook + validation script (`90d8c56`)
- SCAN cursor type bug (`4b92e85`) — caught during cluster run, 15/17
  pass after fix

### Disk pressure (#109)

- `eee6d7c` — ephemeral-storage requests 2Gi / limits 4Gi + recordings
  emptyDir.sizeLimit 3Gi

### Wave 9 audit-driven (today)

- F7 MeshPipeManager `producer.id` not `pipeConsumer.id` (`8d0e613`)
- H17 TransportManager consumer cleanup on producerclose (`04aa50d`)
- H18 WorkerPool eviction on `worker.died` (`fd63ef2`)
- 9.5+9.6 pipe-orphan + HlsMuxer tests (`58b0ed9`, +43 tests)
- Wave 9 plan refresh (`fff1380`)
- Browser Playwright WHIP smoke (`91f149a`, env-gated)
- dcore bump to v0.41.0 (`76b2f1e`)
- WSG cross-repo integration scope (`c9b386c`)

### Cross-repo audit findings

- Inverted-parameter audit (`19a8260`) — 3 findings (F1 callEvents, F10
  webrtcEvents, F7 MeshPipeManager). F1+F10 fingerprint-echo guard
  shipped at `60b4b61`; F7 fixed at `8d0e613`.

## Cluster state

- 3 sfu pods on wave6-fix22 (was wave6-fix21 with DTLS fix; bumped after
  SCAN cursor fix landed)
- Nodes currently cordoned (operator paused for cost)
- Test suite at HEAD: 213/213 pass
- dcore pin: `github:connorhoehn/distributed-core#d877851f` (v0.41.0)

## Open follow-ups (LVS)

| ID | Title | Severity | Notes |
|---|---|---|---|
| #115 | Wave 9 remaining | M | Most shipped; remaining are operator-gated or hub tasks |
| (hub) | WSG WS-push migration | M | Replace `useRecordingState` poll with `recording.state.changed` |
| (hub) | WSG composed-url-current adoption | M | Zero callers today; SES presigned URL TTL risk |
| (hub) | WSG `recording-composed-playback.spec.ts` unskip | S | Single-publisher recording-list bug fix unblocks |
| (op)  | Wave 8.8 Redis HA Sentinel | L | Operator decision on quorum size |
| (op)  | Wave 8.9 OTLP tracing | M | Tempo backend deployment decision |
| (op)  | Wave 9.8 RECORDING_CRASH_RECOVERY_ENABLED prod flip | S | Run validate-crash-recovery.sh, then flip default |

## Followup task list (LVS audit polish)

- `lvs_recording_orphan_adopted_total` metric exposure timing — validation
  script flags it as not visible; could be polling window or prom-client
  exposition lag.
- `lastKnownPodId` semantics in registry — script expects producer's
  owner pod, code records singleton-elected pod. One of them is wrong.

## Audit doc + design artifacts written today

- `.agent/AUDIT-{DEADCODE,SECURITY,PERFORMANCE,CROSS-REPO,STATE-MACHINES,DOCS,WAVE8-RETHINK,TEST-COVERAGE,DEPS,IVS-GAPS}-2026-06-13.md`
- `.agent/WAVE-8-PLAN.md`
- `.agent/SMOKE-1PEER-CLUSTER-2026-06-13.md`
- `.agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md`
- `.agent/METRICS-ENGINE-DESIGN-2026-06-13.md`
- `.agent/METRICS-ENGINE-PHASE2-2026-06-13.md`
- `.agent/NEXT-WAVE-RECOMMENDATIONS-2026-06-13.md`
- `.agent/INVERTED-PARAMETER-AUDIT-2026-06-13.md`
- `.agent/CRASH-RECOVERY-VALIDATION-2026-06-13.md`
- `.agent/WAVE-9-PLAN.md`
- `.agent/WSG-INTEGRATION-SCOPE-2026-06-13.md`

## Statistical summary

- LVS commits: ~50 ships
- dcore commits: ~5 ships (Phase 1+2 utilities, F-SWIM seedAddresses,
  tombstoning, N=20 bench, v0.41.0 release)
- Tests pass: 213/213
- New tests added: ~150+ across mesh, HLS, transport, sweeper,
  metrics, DTLS regression contract
- LOC removed (dead code + metrics-engine adoption): ~900 net
- Real production bugs fixed: DTLS role inversion, recording-list
  zero-prune, SCAN cursor type, F-SWIM synthetic contamination, F7
  pipe ID prescription, H17 consumer zombie, H18 worker eviction

## Suggested next-session priorities

1. **Validate fix22+ in cluster** (post un-pause) — re-run multi-pub,
   multi-channel, recording, crash-recovery smokes
2. **Ship the 3 WSG hub tasks** (cross-repo grant in effect)
3. **Wave 9.8 prod flip of RECORDING_CRASH_RECOVERY_ENABLED**
4. **Wave 8.9 OTLP** if operator decides on Tempo backend
5. **Browser smoke run** (Playwright shipped, needs CI hookup)
