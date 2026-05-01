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

**Dual track: (1) IVS-parity gap closure + (2) distributed-core
Phase 1 (node registry swap).**

IVS-parity gaps that block `videonowandlater` adoption:
- IVS Chat wire-protocol (`/api/channels/:arn/chat` WebSocket)
- HLS Timed Metadata (DATERANGE + in-band ID3)
- DisconnectParticipant / DisconnectUser admin endpoints
- Web Broadcast SDK + Player SDK shims
- Recording retention worker (TTL GC)
- Auth hardening (RS256 + JWKS)
- Sustained-load testing (50 WHIP × 500 viewers)

Distributed-core integration is Phase 1 of 5 (membership swap).
Phase 0 (kernel boot behind flag) is mostly done; pre-condition:
hub#121 (phase-0 smoke regression) must be green before Phase 1
work resumes.

## Self-driven backlog (ranked by strategic priority)

**IVS-parity track (P2–P3):**

1. **IVS Chat WebSocket wire-compat** (`/api/channels/:arn/chat`).
   ~200 LOC. Enables VNL's chat panel, moderation, and captions
   broadcast to drop AWS IVS Chat.
   Pick-this-if: backend API surface is the next target.

2. **HLS Timed Metadata injection** (ID3 tags + EMSG for ad overlays).
   ~150 LOC. VNL's ad-overlay feature is stone-dead without this.
   Pick-this-if: broadcast-channel playback is the next target.

3. **DisconnectParticipant + DisconnectUser endpoints**. ~80 LOC.
   Admin moderation primitives VNL backend expects.
   Pick-this-if: admin-surface gaps are next.

4. **Web Broadcast SDK shim** (finish `web-broadcast-shim/`). ~200 LOC.
   VNL frontend currently imports `amazon-ivs-web-broadcast`; shim
   makes drop-in switch trivial.
   Pick-this-if: frontend SDK compatibility is next.

5. **Player SDK shim** (finish `player-shim/`). ~150 LOC. VNL uses
   `amazon-ivs-player` for TEXT_METADATA_CUE.
   Pick-this-if: player-side SDK compat is next.

6. **Recording retention worker** (TTL-based GC). ~150 LOC. Production
   readiness — prevents S3 bloat.
   Pick-this-if: recording is landing + production concerns next.

7. **RS256 + JWKS auth** (replace HS256). ~150 LOC. Production
   hardening.
   Pick-this-if: auth hardening is prioritized.

8. **Sustained-load script** (50 publishers × 500 viewers). ~200 LOC.
   Scaling validation before VNL production traffic.
   Pick-this-if: load-testing before production cutover.

**Distributed-core integration track (P2–P4):**

9. **Fix phase-0 smoke regression** (hub#121). ~30–80 LOC.
   PREREQUISITE for all Phase 1 work — the canary is red.
   Pick-this-if: this is the blocker.

10. **Wire kernel-events → dcore_* metrics**. ~80–150 LOC. Phase 0
    completion; gates Phase 1 observability.
    Pick-this-if: phase-0 smoke is green.

11. **TD-20: peerLoadProvider wiring**. ~80–150 LOC. Gates Phase 3
    rebalancing.
    Pick-this-if: Phase 3 prep is rolling.

12. **Mediasoup worker health in `/api/health`** (TD-6 §6). ~40–80 LOC.
    Liveness probe depth after zombie-ffmpeg incident.
    Pick-this-if: health-check hardening is prioritized.

**Operator-visibility track (P3–P4):**

13. **Structured-logging adapter** (replace `console.log`). ~150–200 LOC
    per subsystem. Start with `src/recording/`. Multi-pod triage is
    nearly impossible from raw kubectl logs today.
    Pick-this-if: incident debugging is prioritized + logger choice
    (pino) approved.

14. **Surface dcore_* metrics in admin UI**. ~150 LOC. Cluster panel
    in React SPA.
    Pick-this-if: kernel-events metrics (rank 10) done.

15. **validate-partition.sh** (multi-pod partition canary). ~150–200 LOC.
    Phase 2 split-brain testing.
    Pick-this-if: Phase 2 is on deck.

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
