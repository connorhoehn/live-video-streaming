# Session Status — 2026-06-14 (multi-day burst summary)

End-of-day-2 snapshot. ~70+ LVS commits + ~5 dcore commits + ~3 WSG
commits over the 2-day burst.

## Headline wins

- **1-peer cluster smoke GREEN** — DTLS root cause #108 closed at `f161753`
  (WHIP `dtlsRoleFromOffer` was inverted — mediasoup interprets `role` as
  the REMOTE peer's role, not OUR role; the bug made mediasoup send the
  first ClientHello, colliding with Pion's, → OpenSSL FATAL Alert at
  t+218ms). Now WHIP→WHEP round-trips through the NLB with real RTP.
- **Recording-list [] bug fixed** (`6243480`) — every single-publisher
  recording was being deleted by a faulty `hasZeroTracks` prune gate.
- **F-SWIM at scale validated** (dcore N=20 p95=1029ms, 31% headroom),
  synthetic-seed contamination tombstoned (#112), prod-flip unblocked.
- **DTLS regression test** locks in the fix.
- **Inverted-parameter audit** + F1/F10/F7 fixes (callEvents, webrtcEvents,
  MeshPipeManager).
- **WSG-1 + WSG-2 + WSG-3** cross-repo migrations: poll → WS-push,
  composed-url-current adoption, spec.ts unskip.

## All ships, chronological (LVS main)

### Wave 8 + metrics-engine Phase 1/2 (yesterday)
Auth gates, IVS envelopes, JWT migration, zombie sweeper, mesh leaks,
`/api/stages`, TransportManager test coverage, cross-pod integration
test, perf wins, dead-code cleanup, HMAC env alias, README + runbooks
INDEX, composedUrl endpoint, dep cleanup, dcore ARCHITECTURE refresh,
per-ARN QoE histograms + dashboard, test triage, HLS sync→async,
TransportManager BUG-1/BUG-2, metrics-engine Phase 1+2, transcription
wire-up.

### Wave 8.7 crash recovery (yesterday→today)
- `bb15835` initial ship — RecordingSessionRegistry + sweeper + counter
- `90d8c56` runbook + validation script
- `4b92e85` SCAN cursor type bug (caught in cluster, 15/17 pass after fix)
- `40c8d01` validation polish — lastKnownPodId semantics + cluster-wide
  metric sum (today)

### DTLS root cause + validation (yesterday)
- `30d071c` investigation: pion-race hypothesis DISPROVEN
- `f161753` real root cause fix — invert dtlsRoleFromOffer
- `1ec8a83` wave6-fix21 deploy, FIRST GREEN smoke
- `1ab2cff` regression contract test
- `86686f9` cluster recording validation script

### Cluster validation in cluster (yesterday)
- Multi-viewer fanout: 2 concurrent WHEP each got 109 RTP packets
- Recording: 524KB H264 mp4 ffprobe-playable
- HLS: m3u8 + .ts segments via NLB
- Cross-pod 307 redirect path

### F-SWIM (yesterday + today)
- #98: seedAddresses wiring (dcore `8995c9dc`)
- Integration tests un-skip (dcore `06b7d662`)
- #112: synthetic-seed tombstoning (dcore `1498fe56`)
- N=20 convergence bench (dcore `d877851f`)
- v0.41.0 release (dcore tag at `d877851f`)
- LVS dcore pin bump (`76b2f1e`)

### Disk pressure (#109)
- `eee6d7c` — ephemeral-storage requests 2Gi / limits 4Gi + sizeLimit 3Gi

### Wave 9 today
- F7 MeshPipeManager `producer.id` fix (`8d0e613`)
- H17 TransportManager consumer cleanup (`04aa50d`)
- H18 WorkerPool eviction (`fd63ef2`)
- 9.5+9.6 pipe-orphan + HlsMuxer tests (`58b0ed9`, +43 tests)
- Wave 9 plan refresh (`fff1380`)
- Browser Playwright WHIP smoke (`91f149a`)
- dcore bump v0.41.0 (`76b2f1e`)
- WSG cross-repo scope (`c9b386c`)
- 2 LVS auth-gates from WSG flag (`d99bf39`)

### Wave 8.9 OTLP + Wave 9 Layer 1+2 (today)
- `46cf227` GetStream {stream:} envelope (VNL control-plane Phase 1)
- `11dc9f6` OTLP tracing scaffold (gated by OTLP_ENABLED=1)
- `f116108` health-endpoint auth split (public /api/health + adminAuth
  /api/health/detailed + /api/info + /api/stats/* + /api/producers,
  LVS_AUTH_BYPASS startup warn)
- `1667d01` per-tenant rate-limit primitive (unwired)
- `40c8d01` crash-recovery validation polish

### Cross-repo shipped (WSG)
- `02212914` WSG-3 unskip recording-composed-playback.spec.ts
- `06fac672` WSG-2 useComposedUrlRefresh hook (mount + onError + 30min
  triggers, blank-screen guard)
- `76b44fc6` WSG-1 useRecordingState 5s-poll → LVS StageDiscovery
  WS-push (reconnect one-shot poll fallback)

## Cluster state

- Last deployed image: **wave6-fix22** (built on `ae2cdce`)
- Nodes were cordoned by operator mid-session (intentional cost pause)
- LVS test suite: **216/216 pass**
- dcore pin: `github:connorhoehn/distributed-core#d877851f` (v0.41.0)
- WSG: 3 commits on main, TypeScript clean

## Open follow-ups

| Where | Title | Notes |
|---|---|---|
| LVS | Build wave6-fix23 + redeploy when cluster un-pauses | Has DTLS fix + recording-list fix + crash-recovery SCAN + many more |
| LVS | Wire metricsMiddleware to also serve /api/health/detailed pattern | Once OTLP backend selected |
| LVS | Multi-tenancy primitive WIRE-UP | Operator picks tenant-extraction strategy |
| LVS | OTLP backend deployment | Tempo decision needed |
| LVS | Wave 8.8 Redis HA Sentinel | Operator sign-off needed |
| WSG | HangoutOverlay composite adoption | Incremental per global frontend rule |
| WSG | useLVSHangoutShared followup | Context-shared WS, per memory note |
| dcore | F-SWIM prod flip via DCORE_FAILURE_PROTOCOL=swim | Bench p95 = 1029ms validated |
| VNL | useHangout.ts import swap | Operator decision per VNL-CONTROL-PLANE-SCOPE |
| VNL | amazon-ivs-chat-messaging shim | Operator decision |

## Bugs identified + fixed today

- DTLS role inversion (silently broke ALL real browser clients via NLB)
- Recording-list zero-prune (silently deleted ALL single-publisher mp4s)
- SCAN cursor type (silently disabled the crash-recovery sweeper)
- F-SWIM synthetic-seed contamination (silently broke SWIM convergence)
- F7 MeshPipeManager pipe-ID prescription (race-window double-produce)
- H17 zombie consumer (held mediasoup C++ objects past producer death)
- H18 worker eviction (held transport handles past worker.died)
- F1/F10 WS fingerprint echo guard (rejects caller-echoed sfuDtlsParameters)
- 2 LVS auth-gate gaps (/api/channels list + /api/channels/:arn/ready)
- /api/health leaked CPU%/mem%/transport counts to unauthenticated

## Bugs documented as polish (lower priority)

- alert threshold tuning for `sfu_pipe_orphan_targets` (consumersSize=0
  transient spike during arn-warmup)
- HLS_COOLDOWN errors clear the wanted-bit (no retry on next tick)

## What WSG needs from LVS

(Per `.agent/WSG-INTEGRATION-SCOPE-2026-06-13.md`)

- ✅ WSG-1 shipped: poll → WS-push migration
- ✅ WSG-2 shipped: composed-url-current adoption
- ✅ WSG-3 shipped: recording-composed-playback.spec.ts unskipped

WSG is current on all 3 cross-repo asks.

## Audit + design artifacts written this burst

- `.agent/AUDIT-{DEADCODE,SECURITY,PERFORMANCE,CROSS-REPO,STATE-MACHINES,DOCS,WAVE8-RETHINK,TEST-COVERAGE,DEPS,IVS-GAPS}-2026-06-13.md`
- `.agent/WAVE-8-PLAN.md`
- `.agent/WAVE-9-PLAN.md`
- `.agent/SMOKE-1PEER-CLUSTER-2026-06-13.md`
- `.agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md`
- `.agent/METRICS-ENGINE-DESIGN-2026-06-13.md`
- `.agent/METRICS-ENGINE-PHASE2-2026-06-13.md`
- `.agent/NEXT-WAVE-RECOMMENDATIONS-2026-06-13.md`
- `.agent/INVERTED-PARAMETER-AUDIT-2026-06-13.md`
- `.agent/CRASH-RECOVERY-VALIDATION-2026-06-13.md`
- `.agent/WSG-INTEGRATION-SCOPE-2026-06-13.md`
- `.agent/VNL-CONTROL-PLANE-SCOPE-2026-06-13.md`
- `.agent/SESSION-STATUS-2026-06-13.md` + (this file) `-2026-06-14.md`

## Suggested next-session priorities (when cluster un-pauses)

1. **Build wave6-fix23** and validate end-to-end with the new fixes:
   - DTLS regression test against real cluster
   - Recording-list multi-publisher persistence
   - Crash-recovery polish (validate-crash-recovery.sh should now pass 17/17)
   - Multi-publisher cluster smoke
2. **Flip RECORDING_CRASH_RECOVERY_ENABLED=true** in prod
3. **Flip DCORE_FAILURE_PROTOCOL=swim** in prod (after one bake cycle)
4. **Tempo backend decision** (unblocks OTLP)
5. **Continue WSG HangoutOverlay incremental composite adoption**
   (4-5 swaps per session, per the frontend-discipline rule)
