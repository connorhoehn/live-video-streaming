# Constitution: live-video-streaming

> Living document. Operator-edits override; agent-proposed edits go via
> handoff to operator (don't silent-commit). Workers re-read on every
> `/clear`. This is the north star when no task is dispatched.

## Mission

Operate this repo as **infrastructure** — specifically, the planned
AWS-IVS replacement for `videonowandlater`. A horizontally-scalable
mediasoup SFU plus the IVS-shaped HTTP surface (channels, WHIP/WHEP,
HLS, recording, RTMP). Default operating-mode bias: "operator and
developer experience first". IVS feature parity is nearly done; new
work should make the cluster easier to *run* (observability, self-
healing, drop-in tools compat) and close the remaining IVS-parity
gaps for `videonowandlater` to drop AWS and consume this repo.

## Scope

**This project IS:**
- A working codebase at `/Users/dev/Projects/live-video-streaming` with its own existing
  conventions, tests, and architectural choices.
- A leaf application by default — assume no other agent pins to its
  source unless the kickoff audit finds otherwise.

**This project IS NOT:**
- A place to invent shared abstractions belonging in a sibling
  library — file a task for the appropriate library agent if needed.
- A staging ground for speculative features without a documented
  pull signal in `.planning/` or recent commits.

## Hard rules — non-negotiable, in addition to worker-template.md

1. **NEVER run cloud apply.** Includes (non-exhaustive):
   - `cdk deploy` / `cdk destroy` / `cdk bootstrap`
   - `aws ... create / update / delete / put / sync` (read-only
     `describe / list / get` is fine for diagnostics)
   - `terraform apply` / `terraform destroy`
   - `kubectl apply` / `kubectl delete` / `helm install` / `helm upgrade`
   - `gcloud ... deploy` / `az ... create`
   - `npm run deploy` / `npm run destroy` / equivalent shell scripts.
   You may *write* IaC, *run synth/plan*, *run unit tests*. You may NOT
   execute apply.
2. **NEVER alter production data** even via "dev" tooling.
3. **No new secrets in code or commits.** Existing secret-management
   patterns may be extended; new credentials go in env or SSM.
4. The "no AWS deploys" hard rule already in worker-template.md
   applies fully — these are amplifications.

## Current phase

**IVS-parity code COMPLETE (2026-05-01). Now: post-parity hardening +
distributed-core activation flip.**

All 8 critical IVS-parity gaps shipped in code (hub#140-146, #235-236);
runtime activation is split across two modes — see Activation matrix
below. Production pods today boot in **legacy coordinator mode**
(`USE_DISTRIBUTED_CORE` unset; see `src/app.js:67`), which means a
subset of shipped code (RecordingGc, in-process ChannelReaper,
PipePullHandler, ChannelOwnershipRouter) is dormant.

- ✅ IVS Chat wire-protocol (hub#140, #236) — active in both modes
- ✅ HLS Timed Metadata (hub#141, #235) — active in both modes
- ✅ DisconnectParticipant / DisconnectUser (hub#142) — active in both modes
- ✅ Web Broadcast SDK + Player SDK shims (hub#146, #147, #152)
  — `/api/channels/:arn/ws` discovery adapter (`src/ws/stageWsServer.js`)
  active in both modes; cross-pod fan-out only in distributed-core mode.
- ✅ Recording retention worker (hub#144) — `src/workers/recording-gc.js`
  + `SingletonManager` (`src/cluster/singletons.js`) shipped, but
  `SingletonManager.start()` runs only when `USE_DISTRIBUTED_CORE=true`
  (see `src/app.js:558`). Legacy mode relies on the
  `channel-reaper` k8s CronJob (`k8s/channel-reaper-cron.yaml`) as a
  workaround; the CronJob has been seen in Error state, so flipping
  the dcore activation is the strategic fix.
- ✅ Auth hardening RS256 + JWKS (hub#145) — active in both modes
- ✅ Sustained-load testing 50×500 (hub#143)

VNL can adopt today on the legacy code paths. Next hardening lever:
flip `USE_DISTRIBUTED_CORE=true` (see `hack/RUNBOOK-DCORE-FLIP.md`) to
activate the dormant singleton workers and cross-pod fan-out.

## Activation matrix

| Feature | Code in main | Active in legacy mode | Active in distributed-core mode |
|---|---|---|---|
| IVS Chat WS (hub#140) | ✅ | ✅ | ✅ |
| Stage WS (hub#146) | ✅ | ✅ | ✅ |
| JWKS endpoint | ✅ | ✅ | ✅ |
| Cross-pod stream events fanout | ✅ | ❌ (per-pod only) | ✅ |
| RecordingGc (hub#144) | ✅ | ❌ | ✅ |
| ChannelReaper singleton | ✅ | ❌ (CronJob fallback) | ✅ |
| PipePullHandler | ✅ | ❌ | ✅ |
| ChannelOwnershipRouter (Raft) | ✅ | ❌ | ✅ |

## Self-driven backlog (ranked by strategic priority)

**IVS-parity shipped.** All 8 critical gaps closed (hub#140-146,
#235-236). VNL can now adopt. New backlog focuses on post-parity
hardening + distributed-core integration.

**Post-parity hardening (P3–P4):**

1. ~~**Player SDK polish — TEXT_METADATA_CUE edge cases**.~~ SHIPPED
   (hub#780, commit ed6bef9, 2026-05-04). 16 unit tests validate
   extractTextMetadataCues and decodeId3SampleText edge cases in
   player-shim/test/text-metadata-cue.test.js (252 LOC).

2. ~~**Broadcast SDK shim — full WHIP lifecycle coverage**.~~ SHIPPED
   (hub#274 reconnect + hub#353 tests, commits 81fdc1c + 57e2e31,
   2026-05-01). RTCPeerConnection health monitoring, auto-reconnect,
   error states (PUBLISH_ERROR/SUBSCRIBE_ERROR); 17 unit tests in
   web-broadcast-shim/test/stage-lifecycle.test.js.

3. ~~**Recording GC observability** (hub#144 follow-up).~~ SHIPPED
   (hub#284, commit df826d9, 2026-04-??). Pino-structured events for
   sweep start/end with nodeId/ttlMs/cutoffTimestamp/keysScanned/
   deleted/skipped/errors/durationMs already in src/workers/recording-gc.js
   lines 108-163.

4. ~~**Chat WebSocket multi-pod fan-out smoke test** (hub#151 follow-up).~~
   SHIPPED (hub#287, commit 6e86399, 2026-05-01). testThreePodsPartitionRecovery
   validates Redis pub/sub across 3 pods with partition simulation in
   test/chat-hub-fanout.test.js (95 LOC).

5. ~~**Auth token refresh edge-cases** (hub#145 follow-up).~~ SHIPPED
   (hub#289, commit feabf56, 2026-05-01). 5 edge-case tests validate key
   rotation, invalid kid, clock skew (nbf/exp), JWKS degradation in
   test/auth-edge-cases.test.js (238 LOC).

**Distributed-core integration (P2–P4):**

6. ~~**Fix phase-0 smoke regression** (hub#121).~~ RESOLVED (hub#257,
   commit 6f5c28c, 2026-05-01) — smoke test green, upstream contract
   stabilized.

7. ~~**Wire kernel-events → dcore_* metrics**.~~ SHIPPED (hub#259, commit
   c1f6892, 2026-05-01). Kernel.failureDetector events now trigger immediate
   metric updates; polling reduced 5s→30s. Phase 0 complete.

8. ~~**TD-20: peerLoadProvider wiring**.~~ SHIPPED (hub#260, commit a3e0aa6,
   2026-05-01). peerLoadProvider() adapter wired to RebalancePolicy; Phase 3
   rebalancing gates satisfied.

9. ~~**Mediasoup worker health in `/api/health`** (TD-6 §6).~~ SHIPPED
   (commit 31a1772, 2026-04-30). Liveness probe now calls worker.getDump() +
   getResourceUsage() with 1s timeout; wedged workers → 503 unhealthy.

**Operator-visibility (P4):**

10. ~~**Surface dcore_* metrics in admin UI**~~ SHIPPED (hub#150, commit
    81778d9, 2026-04-30). Cluster dashboard tab polls /api/cluster/snapshot
    every 5s, shows member statuses + 5 metric tiles (owned/orphaned/
    duplicate-claim/locks).

11. ~~**validate-partition.sh** (multi-pod partition canary) (hub#132).~~
    SHIPPED (commits cf8d8e4 + b8d8fd1 + c707124, last validated TTR=1s
    with split-brain prevention green). scripts/validate-partition.sh
    isolates sfu-0 via iptables, asserts majority partition stays
    writable, measures TTR vs the 15s budget, and verifies at most one
    pod owns any channel post-heal. Wired into validate-all.sh.

## User-facing framing

Default personas (kickoff audit may refine):
- **End-user**: people using the product. What they see, what works,
  what stops breaking.
- **Operator (you, on-call)**: what they can debug, intervene on,
  observe.

Frame `User impact:` summaries in the right persona for the change.
Internal refactors with no user-visible change should say so
explicitly — don't fabricate impact.

## Good-enhancement criteria

A self-driven task is worth claiming if it satisfies AT LEAST ONE of:
- Closes a `.planning/` follow-up older than 2 weeks.
- Removes a documented techdebt item.
- Adds tests for a code path with thin coverage.
- Hardens a recently-shipped feature.
- Improves operator visibility (logs, metrics, dev CLI ergonomics).

A self-driven task is **NOT** worth claiming if it:
- Adds an exported symbol with no consumer.
- Refactors a green code path with no measured benefit.
- Touches IaC without a corresponding user-facing reason.
- Spends >200 LOC across implementation. Larger ⇒ raise a blocker
  for operator scope review.

## Daily cap

**Default: up to 30 self-driven tasks per UTC day per agent session.**
Override file: `$AGENT_HUB_ROOT/.budget-live-video-streaming` (integer)
supersedes the default when present. Read every `/clear`.

Anthropic weekly limit handled separately via `.cooldown_until`.

## Constitution review cadence

After every 5 self-driven `task.done` events, re-read this file +
the last 5 done summaries. Propose edits via handoff to orchestrator —
never silent-commit constitution changes.

## Cross-repo contracts

**Consumes:**
- **`distributed-core`** at `file:../distributed-core` (sibling repo).
  Phase 0 installed via local `file:` link; switching to published
  npm artifact is hub#131 (blocked on upstream publish). All cross-
  project deps must go via published git artifacts (hub#103 policy).

**Consumed by (future):**
- **`videonowandlater`** (web + mobile social app) — will replace its
  AWS IVS dependency with this repo once IVS-parity gaps close.
- **`websocket-gateway`** (WebSocket pub/sub) — currently consumes
  AWS IVS Chat; will switch to this repo's IVS Chat replacement once
  Phase G6 ships.

**Affected by upstream changes:**
- distributed-core primitives (Cluster, ResourceRouter, FailureDetector,
  AutoReclaimPolicy) — handoffs expected on breaking changes.

## Kill-switch

If `$AGENT_HUB_ROOT/.no_self_driven` exists, do NOT enter the
self-generation step. Only execute dispatched work. Idle when the
dispatched queue is empty.
