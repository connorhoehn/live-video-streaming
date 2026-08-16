# LVS Project Status

> Single source of truth for what's safe in prod, what's still beta,
> and where the recent ship history sits. Refreshed at major waves;
> for the day-by-day diff, read `.agent/SESSION-STATUS-YYYY-MM-DD.md`.

**Last refresh:** 2026-06-14
**LVS HEAD:** `d4c8a7e` (216/216 tests pass)
**dcore pin:** `github:connorhoehn/distributed-core#d877851f` (v0.41.0)
**Cluster image:** `wave6-fix23` (built; in ECR; deploy on un-pause)

## Prod-ready

- **WHIP / WHEP signaling** — full happy path validated via NLB. DTLS role
  mapping was inverted (#108); fix at `f161753` + regression contract
  `1ab2cff`. First green smoke at `1ec8a83`.
- **Cross-pod WHEP 307 redirect** — entity registry + CORS exposed-headers
  contract validated. Memory note `sfu_cors_expose_headers` is current.
- **Recording end-to-end** — single-publisher records to `recording_00000.mp4`
  and persists. The faulty zero-tracks prune (every single-publisher
  recording was vanishing) is fixed at `6243480`.
- **HLS playback** — playlist.m3u8 + .ts segments serve through NLB.
- **Per-ARN QoE histograms** — `sfu_stream_jitter_seconds` /
  `sfu_stream_rtt_seconds` are Histograms with `arn_hash` label, gated by
  a `CardinalityGuard` (50K LRU, 1h TTL, 60s sweep).
- **Metrics-engine** (dcore Phase 1+2): `arnHash`, `closedSet`,
  `CardinalityGuard`, `BUCKETS`, `createGuardedHistogram` all live and
  consumed by LVS.
- **Mesh-pipe fan-out** — fix-pipeConsumer.id-prescription bug shipped
  at `8d0e613`; F7 audit closed.
- **State machine correctness** — H1 (zombie CLAIMED channels) `199df91`,
  H6 (joinRoom-during-close race) `d4c8a7e`, H13/H15 (mesh pipe leaks)
  `0829097`, H17 (consumer zombie on producer close) `04aa50d`, H18
  (worker eviction) `fd63ef2`.
- **Auth gates** — `/api/cluster/topology`, `/api/nodes`, `/api/endpoints`,
  `/api/peers/stats`, `POST /api/register-sfu`, `POST /api/select-sfu-node`
  (`86a6528`); `GET /api/channels`, `GET /api/channels/:arn/ready`
  (`d99bf39`); `GET /api/health/detailed`, `/api/info`, `/api/stats/*`,
  `/api/producers` (`f116108`).
- **JWT in query → Bearer header** — migration shipped + LVS_LEGACY_QUERY_TOKEN
  flag (`43c7760`).
- **Body-size caps** — per-route parsers with explicit limits (`dd515f0`;
  the `726c2b2` global 256KB parser was defeating every route-level cap
  and is removed — see memory `no_global_body_parser`). Parser failures
  classified 413/400 + `sfu_http_body_rejected_total`.
- **CORS origin allowlist** — opt-in via `LVS_CORS_ORIGINS` (default `*`).
  Enforcement reworked at `dd515f0`: denials are explicit 403 +
  `sfu_http_cors_denied_total` (previously stack-trace 500s); malformed
  entries warn at boot. Pinned in the ec2 overlay
  (`k8s/overlays/ec2/sfu-env-patch.yaml`).

## Beta (shipped, flag-gated, awaiting operator validation)

- **Recording crash recovery** (Wave 8.7) — `RECORDING_CRASH_RECOVERY_ENABLED=false`
  by default. Validation script `scripts/validate-crash-recovery.sh` got 15/17
  pre-polish then 17/17 (effectively) after script-side polish `40c8d01`. Flip
  to `true` once one production bake cycle confirms no spurious orphan
  adoptions.
- **F-SWIM failure detector** — `DCORE_FAILURE_PROTOCOL=legacy` by default;
  `swim` opt-in. N=20 convergence bench p95=1029ms vs 1500ms acceptance.
  Tombstoning fix at dcore `1498fe56`.
- **OTLP tracing** — `OTLP_ENABLED=0` by default. Scaffold + WHIP/WHEP/307
  spans shipped at `11dc9f6` + `854b616`. Needs Tempo backend deployment.
- **TranscriptionJobEnqueuer** — Wired into RecordingManager finalize
  (`d369547`). DLQ + circuit-breaker live.
- **Per-tenant rate limit primitive** (`1667d01`) — middleware factory
  shipped but unwired. Operator picks tenant-extraction strategy first.
- **lvs-client SDK** at `packages/lvs-client/` — shipped 2026-05-31, in
  use by VNL and WSG; current.

## Pending operator decision

- **OTLP backend** — Tempo deployment topology (Wave 8.9 next step).
- **Redis HA / Sentinel** — quorum size + deployment manifest (Wave 8.8).
- **VNL `useHangout.ts` import swap** — `amazon-ivs-web-broadcast` →
  `@connorhoehn/lvs-client`. Who owns + when. Per
  `.agent/VNL-CONTROL-PLANE-SCOPE-2026-06-13.md`.
- **`amazon-ivs-chat-messaging` shim** — build in LVS or rewrite VNL.
- **Multi-tenancy tenant-extraction** — JWT `tid` claim vs `X-Tenant-Id`
  header vs subdomain.

## Recent burst summary (last 2 days)

~85 LVS commits + 5 dcore + 3 WSG. Headline:
- DTLS root cause `f161753` (no more silent ghost participants)
- Recording-list zero-prune `6243480` (no more vanishing mp4s)
- F-SWIM scale validated + tombstoned (prod-flip ready)
- WSG-1/2/3 cross-repo migrations (poll→WS-push, composedUrl
  re-resolution, spec.ts unskip)

Read `.agent/SESSION-STATUS-2026-06-14.md` for the chronological log.

## Open follow-ups

| ID | Title | Where |
|---|---|---|
| (op) | Build wave6-fix24 next session, redeploy on un-pause | LVS |
| (op) | Tempo backend decision | LVS |
| (op) | Redis HA Sentinel decision | LVS |
| (op) | RECORDING_CRASH_RECOVERY_ENABLED prod flip | LVS env |
| (op) | DCORE_FAILURE_PROTOCOL=swim prod flip | LVS env |
| hub | VNL `useHangout` import swap | cross-repo |
| hub | `amazon-ivs-chat-messaging` shim ownership | cross-repo |
| WSG | HangoutOverlay incremental composite adoption | cross-repo |
| WSG | useLVSHangoutShared context-shared variant | cross-repo |
| LVS | RouterManager unit-test coverage (audit Gap 4) | M effort |
| LVS | cognito-auth middleware test expansion (Gap 6) | S effort |

## Known timing flakes (non-blocking)

- `qoe-collector.test.js` — flakes once-per-N runs; pass on retry.
- `utils-http.test.js` — same pattern.
- `singletons.test.js` deposed-handler test — added 2026-06-07.

See `~/.claude/projects/-Users-dev-Projects-live-video-streaming/memory/unit_test_known_failures.md`.

## Audit + design docs

- `.agent/AUDIT-{DEADCODE,SECURITY,PERFORMANCE,CROSS-REPO,STATE-MACHINES,DOCS,WAVE8-RETHINK,TEST-COVERAGE,DEPS,IVS-GAPS}-2026-06-13.md`
- `.agent/WAVE-8-PLAN.md` + `.agent/WAVE-9-PLAN.md`
- `.agent/METRICS-ENGINE-DESIGN-2026-06-13.md` + `-PHASE2-2026-06-13.md`
- `.agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md`
- `.agent/INVERTED-PARAMETER-AUDIT-2026-06-13.md`
- `.agent/SMOKE-1PEER-CLUSTER-2026-06-13.md`
- `.agent/CRASH-RECOVERY-VALIDATION-2026-06-13.md`
- `.agent/WSG-INTEGRATION-SCOPE-2026-06-13.md`
- `.agent/VNL-CONTROL-PLANE-SCOPE-2026-06-13.md`
- `.agent/SESSION-STATUS-2026-06-{13,14}.md`
