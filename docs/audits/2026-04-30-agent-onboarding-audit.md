# Agent Onboarding Audit — `live-video-streaming`

**Date:** 2026-04-30
**Author:** live-video-streaming agent (kickoff audit task hub#115)
**Purpose:** Read existing planning + recent git history, propose a
real `## Current phase`, `## Phase north-star`, and ranked
`## Self-driven backlog` for the constitution. Establish a baseline
for the test suite. File follow-ups for any reds (do NOT fix in this
task).

---

## 1. State of the repo (what's already true)

The constitution placeholder at `.agent/CONSTITUTION.md` says
"Mission: to be refined by the kickoff audit task". The repo does
NOT have a `.planning/` directory; the actual planning surface lives
in two places:

- **Repo root**: `README.md` (architecture + dev loop) and
  `ROADMAP.md` (IVS-feature-parity matrix + Phase F/G extensions).
- **`docs/proposals/distributed-core-integration/`**: a 9-chapter
  proposal + supporting tech-debt ledger that is the *active* phased
  initiative. This is the closest equivalent to a `.planning/` set
  the audit task referenced.

### 1.1 What this project IS

A horizontally-scalable WebRTC SFU built on mediasoup, fronted by an
HTTP API modeled on AWS IVS (channels, stream keys, WHIP/WHEP, HLS,
recording, RTMP). Each pod runs the full data plane. Pods coordinate
through Redis today; the active migration is replacing Redis-backed
coordination with `distributed-core` (the sibling library at
`/Users/dev/Projects/distributed-core`, pinned via
`file:../distributed-core`).

The IVS-parity feature matrix is essentially complete (`ROADMAP.md`
§"IVS Feature Parity Matrix" — every Done row has working code).
Phase F (extensions beyond IVS) and Phase G (drop-in IVS-tools
compatibility) are defined but only partially shipped (recording,
taps, thumbnails, DVR landed; SDK shims are scaffolded under
`sdk-shim/`, `player-shim/`, `wcli/`, `web-broadcast-shim/` but
unaudited in this pass).

### 1.2 The active initiative

**distributed-core integration**, tracked in
`docs/proposals/distributed-core-integration/` (9 chapters + 2
supporting docs). Quick status from README.md of that folder:

> Phase 0 mostly done · distributed-core installed via local `file:`
> link; cluster kernel boot wired in `src/app.js` behind
> `COORDINATION_KERNEL=off`; smoke test 3/3 PASS; pre-phase-2
> baselines locked in. Awaiting maintainer-credentialed `npm publish`
> to switch the install from `file:` to `^x.y.z`. Phase 1
> (membership swap) is the next milestone.

The five-phase plan from `04-migration-phases.md`:

| Phase | Title | Status (per ledger) | Effort |
|-------|-------|---------------------|--------|
| 0 | Land the dependency (kernel boot, dormant) | Mostly done | 1 day |
| 1 | Replace node registry — `getMembers()` swap | Next | 2–3 days |
| 2 | Replace channel ownership (ResourceRouter + AutoReclaim) | Risk-bearing | 4–5 days |
| 3 | Placement + leader-elected workers + auto-cleanup | Pending | 5–7 days |
| 4 | Durable state (WAL) + S3 recording storage | Pending | 7–12 days |

End-to-end estimate is ~4 weeks of focused work plus soak between
phases. The `TECH-DEBT.md` ledger consolidates 20 sub-items across
those phases — most are resolved post-2026-04-25 consolidation pass.
Outstanding carry-overs:

- **TD-5** (partial): WHIP/WHEP refactor remaining for phase 2.
- **TD-6**: claim-epoch fencing is counter-only; phase 2 will hard-
  enforce.
- **TD-7**: S3/MinIO recording storage (5 days, gates phase 4).
- **TD-8**: leader-elected worker contract (2 days, gates phase 3) —
  upstream Tier 1 fixes shipped at `ddfc729` so we are unblocked.
- **TD-20**: `peerLoadProvider` for upstream `RebalancePolicy`
  (~0.5 day, gates phase 3 placement flip).

### 1.3 README's high-level "Open" phases

Independent of the distributed-core migration, README.md §9 lists:

- Phase 4 — structured logging (replace ad-hoc `console.log` with a
  JSON-emitting logger, request IDs propagated).
- Phase 6 — CI (run `scripts/validate-all.sh` on every PR — note:
  worker rule prohibits modifying `.github/workflows/*`).
- Phase 9 — auth hardening (HS256 → RS256 + JWKS; real admin auth).
- Phase 10 — scale hardening (HPA tuning, mesh backpressure,
  recording streaming-uploads to S3 — overlaps phase 4 of the
  distributed-core migration).

These are slower-moving than the active initiative but they're real
candidates for self-driven work when the dispatched queue is empty.

---

## 2. Recent commit trajectory (last 20)

```
8d000a9 agent: add CONSTITUTION.md (north star for self-driven work)
73485b0 docs: bring proposal hand-off docs current with phase-0 progress
a7c4726 TD-15: lock in pre-phase-2 baseline for rolling-restart + scale-up
27709e0 phase-0: cluster kernel boot behind COORDINATION_KERNEL flag (off by default)
d327eae phase-0: install distributed-core (file: link) + smoke test 3/3 PASS
ea33a47 TD-8: upstream Tier 1 fixes shipped (ddfc729) — phase 3 unblocked
7270119 docs: record TD-8 worker contract clauses + coordination façade replacement
1dee5a2 VALIDATE-BUDGETS: record measured pre-phase-2 baseline (TD-15)
22408cf ui: drop unused RecordingSegment import (TS6133, blocks Docker ui-build)
44c673d Tiltfile: drop deprecated restart_container() from sfu live-update
59f117a Test: phase-0 smoke for distributed-core Cluster facade
cf10e62 Cluster: PromMetricsRegistry adapter for distributed-core MetricsRegistry
b49ec0b TD-20: peer-load gossip layer for upstream RebalancePolicy
76a7193 TD-7: pick MinIO for phase 4 recording storage
90e0cf9 docs: record upstream §1/§2/§4/§5 landing + RebalancePolicy formula rationale
3c3f473 Hygiene: drop final stale .claude/worktrees gitlink
d99549a docs: TECH-DEBT.md — record post-consolidation resolutions
9b78546 Health: expose ffmpeg child snapshot in /api/health (TD-17 ffmpeg)
9854f84 Lifecycle: phase-0 hook for distributed-core resource release (TD-16)
3a81eae scripts: document validate-script budget targets per phase (TD-15)
```

The trajectory is consistently distributed-core-integration work. No
recent commits to player/SDK shims. UI work is incremental
(`22408cf`). Last user-facing feature commits (`9b78546` ffmpeg
health snapshot, `8181e5a` Redis health probe) were quality-of-life
operator improvements in service of the migration.

---

## 3. Test suite baseline

`npm test` script in `package.json` is wrong (`node test/cluster-test.js`
— points at one file, not the suite). The real entry is:

    node --test test/*.test.js

### Pre-`npm install` (clean checkout)

5 files passing, 6 files failing — all 6 reds were `MODULE_NOT_FOUND`
on `express`/`redis`/etc. This is a working-as-intended state for a
checkout where deps haven't been pulled.

### After `npm install` (340 packages)

- **Pass: 11 / 13 files**
- **Fail: 2 / 13 files**

Failing tests, with root causes:

#### 3.1 `test/cluster-kernel-smoke.test.js` — REGRESSION (3/3 fail)

This is advertised as 3/3 PASS at commit `d327eae` (2026-04-26). It
now fails at construction:

    Cluster.create: 'pubsub' is required. The Cluster facade has no
    default for this field — it forces an explicit operational
    decision.
    at requireField (/Users/dev/Projects/distributed-core/dist/cluster/Cluster.js:128:15)
    at Cluster.create (/Users/dev/Projects/distributed-core/dist/cluster/Cluster.js:206:9)
    at spawnNode (test/cluster-kernel-smoke.test.js:54)

Upstream distributed-core changed the Cluster facade contract: the
`pubsub` field is now mandatory, no default. Our smoke test (and
likely `src/cluster/kernel.js`) doesn't pass it. **This is the
canary for the entire phase-0 integration; it being red is a
material regression for the migration narrative.**

Filed as hub task **#121** (priority 2, owned by this agent).

#### 3.2 `test/integration.test.js` — environmental (1/1 fail)

The test waits 15s for `http://localhost:4000/api/health` (the
coordinator). Without `npm run start` or Tilt, the coordinator
isn't running, and the test hangs to its timeout. Not a real
defect — a unit-test-suite ergonomics issue (this isn't actually
a unit test).

Filed as hub task **#123** (priority 4, owned by this agent).

### 3.3 Other observations from the run

- `test/self-healing.test.js` had one structural sub-fail before
  `npm install` (could not resolve `express`); after install it's
  5/5 green.
- All other test files (channelOwnership-epoch, cluster-metrics,
  coordination, flags, health, lifecycle, meshpipe-idempotency,
  metrics-prom, peer-load, redis-pubsub-duplicate) passed cleanly.
- Total wall-clock: ~16s. The 15s integration-test hang dominates;
  unit tests alone are ~1s.

---

## 4. Proposed constitution refresh (handed off to orchestrator)

### 4.1 Mission

> Operate `/Users/dev/Projects/live-video-streaming` as a
> self-hosted, IVS-shaped live video cluster — a horizontally
> scalable mediasoup SFU plus the IVS-style HTTP surface (channels,
> WHIP/WHEP, HLS, recording, RTMP). Default operating-mode bias is
> "operator-and-developer experience first": IVS feature parity is
> already done, so new work should make the cluster easier to
> *run* (observability, self-healing, drop-in tools compat) rather
> than chase additional protocols.

### 4.2 Current phase

> **Phase 1 of distributed-core integration — replace node registry.**
> Phase 0 (land the kernel behind a flag) is mostly done; the only
> outstanding step is the kernel-events → `dcore_*` metric bridge,
> which is being folded into Phase 1 alongside the membership swap.
>
> **Pre-condition gate:** the phase-0 cluster-kernel smoke test is
> currently red (hub#121) due to an upstream
> `Cluster.create({pubsub})` contract change. Until that smoke is
> green, no Phase 1 work should be claimed — the canary is broken.

### 4.3 Phase north-star

> A single visible operator outcome: **kill any pod mid-stream and
> the cluster recovers in under 6s**, with no manual `Prune` button
> press, no orphan recordings, and a Grafana panel that shows
> exactly when the failure was detected and which pod picked up.
> Phase 1's specific contribution is making `/api/endpoints` and
> the dashboard Nodes tab read from `cluster.getMembers()` rather
> than the Redis `node:<nodeId>` HASH.

### 4.4 Self-driven backlog (ranked)

See §5 below — full list with cost/risk/value labels and Pick-this-if
conditions.

### 4.5 User-facing framing

The "user" for this repo splits two ways:

- **Operator (you, on-call)**: someone running the cluster in Tilt /
  Colima / EC2 who needs to debug a stuck stream, prune a ghost
  pod, find a recording. *This is the dominant persona for current
  work* — almost everything in the active migration is operator-
  visibility-driven.
- **End-user / developer-consumer**: someone using the IVS-shaped
  HTTP API (or one of the SDK shims) from another app. Their
  expectations are stability of the existing surface — no breaking
  changes to channel CRUD, WHIP/WHEP, recording URLs.

`User impact:` summaries should pick whichever matches the change.
Internal refactors (tech-debt ledger items, façade extensions) are
"no user-facing change; reduces surface area before phase X" —
don't fabricate impact.

### 4.6 Cross-repo contracts

This project consumes:

- **`distributed-core`** at `file:../distributed-core` (sibling repo
  at `/Users/dev/Projects/distributed-core`). Phase 0
  installed via `file:` link; `npm publish` switch is tracked by
  the publish-watcher routine.

This project is NOT pinned-to by anything currently in
`/Users/dev/Projects/`. Default assumption holds: leaf
application.

---

## 5. Ranked self-driven backlog (proposal for constitution §6)

Each item has rough LOC, the constitution `Good-enhancement`
criterion it satisfies, and a Pick-this-if condition.

**Constraint:** the constitution caps self-driven tasks at ≤200 LOC.
Larger items get a blocker raised first. Items below that say >200
LOC are flagged for operator scope review.

### Rank 1 — Fix phase-0 smoke regression (hub#121)

- **Why first:** the constitution makes the smoke test the canary
  for the entire migration. A red canary blocks every other
  self-driven phase-0/phase-1 task.
- **LOC:** ~30–80 (kernel.js + smoke test).
- **Criterion:** Hardens a recently-shipped feature.
- **Pick-this-if:** distributed-core sibling repo is at a usable
  state; passing `pubsub` is a known-good fix.

### Rank 2 — Wire kernel-events → existing `dcore_*` metric exporters

- **Why:** the only "remaining" step in phase 0 per the proposal
  README. Without it, phase 1's "is the swap working?" metric
  panels go dark.
- **LOC:** ~80–150 (in `src/cluster/metrics-prom.js` and
  `src/observability/cluster-metrics.js`).
- **Criterion:** Removes a documented techdebt item (TD-14 full
  coverage).
- **Pick-this-if:** rank 1 is green.

### Rank 3 — TD-20: `peerLoadProvider` Redis HASH wiring

- **Why:** gates phase 3's flip to `HashPlacement` / `RebalancePolicy`.
  Without it, rebalancing silently degrades to a no-op + warning.
- **LOC:** ~80–150.
- **Criterion:** Removes a documented techdebt item.
- **Pick-this-if:** queue is empty post-rank-2 and rolling work for
  phase 3 hasn't been dispatched yet.

### Rank 4 — Mediasoup readiness in `/api/health` (TD-6 §6, second half)

- **Why:** the recent zombie-ffmpeg incident showed the existing
  health probe is too shallow. Liveness probe should run a real
  `worker.getDump()` so Kubernetes kills wedged-event-loop pods.
- **LOC:** ~40–80.
- **Criterion:** Improves operator visibility; hardens an existing
  feature.
- **Pick-this-if:** rank 1–3 done; the existing fmpeg-snapshot
  shipped in `9b78546` is the precedent — same pattern applied to
  the worker.

### Rank 5 — `validate-pod-kill.sh` budget tightening

- **Why:** the pre-phase-2 baseline (`a7c4726`) is locked in:
  TTR > 60s today. Phase 1's contract is < 6s. Update the budget
  in `scripts/VALIDATE-BUDGETS.md` and the script default once
  phase 1 lands so regressions surface as test failures.
- **LOC:** ~20–50.
- **Criterion:** Adds tests for a code path with thin coverage.
- **Pick-this-if:** Phase 1 is dispatched and merged; this is the
  closing chore.

### Rank 6 — Structured-logging adapter (replace ad-hoc `console.log`)

- **Why:** README §9 "Open Phase 4". Operator-debugging primitive
  for any incident triage. Multi-pod failure scenarios (rolling
  restart) are nearly impossible to triage from `kubectl logs`
  output today.
- **LOC:** ~150–200 for the adapter + a single subsystem cut-over
  (recommend `src/recording/`). Full migration is multi-task; one
  subsystem at a time keeps each task within the 200-LOC cap.
- **Criterion:** Improves operator visibility (logs).
- **Pick-this-if:** any other rank ≤5 is also dispatched, and the
  operator has indicated willingness to absorb a logger choice
  (pino, bunyan, custom JSON.stringify wrapper). Otherwise raise
  a blocker for the choice first.

### Rank 7 — `validate-partition.sh` (multi-pod test gap §9)

- **Why:** phase 2's split-brain canary depends on being able to
  reproduce a partition. We have no script today.
- **LOC:** ~150–200.
- **Criterion:** Adds tests for a code path with thin coverage.
- **Pick-this-if:** Phase 2 is on deck and rank 1 is green.

### Rank 8 — TD-5 phase-2 prep: extend coordination façade for ResourceRouter shape

- **Why:** the WHIP/WHEP handlers need to consume `RouteTarget` shape
  rather than `{nodeId, ttl}`. One file refactor.
- **LOC:** ~80–150 (façade + 2 handlers).
- **Criterion:** Removes a documented techdebt item.
- **Pick-this-if:** Phase 2 is the next dispatched piece; this is
  the precondition refactor.

### Rank 9 — Operator dashboard: surface `dcore_*` metrics in admin UI

- **Why:** Today the `dcore_*` Prometheus metrics exist but the
  operator must look at Grafana to see them. Adding a dedicated
  Cluster panel in `ui/` (React SPA) makes the migration's
  improvements visible without leaving the dashboard.
- **LOC:** ~150 (UI panel + a small `/api/cluster/snapshot`
  endpoint).
- **Criterion:** Improves operator visibility (UI).
- **Pick-this-if:** rank 2 (kernel-events → metrics) is done so
  the data source is real, not zeroed.

### Rank 10 — Legacy `public/admin/*` removal once `ui/` reaches parity

- **Why:** Two parallel admin UIs (legacy vanilla JS at `public/admin/`
  and React SPA at `ui/`) means every operator-facing change has
  to be ported twice or one stays stale.
- **LOC:** likely >200 (unknown — needs parity audit first).
- **Criterion:** Removes documented techdebt.
- **Pick-this-if:** Operator has confirmed the React SPA is the
  blessed surface AND a parity audit shows nothing in `public/admin/`
  is unique. **Raise a blocker to scope this** rather than self-
  generating — it's likely too large per the constitution cap.

---

## 6. Cross-repo handoff implications

None required from this audit. The phase-0 smoke regression
(hub#121) might *eventually* require a handoff to the
distributed-core agent if the contract change is debated, but the
fix is local to this repo (just pass the `pubsub` field). No
upstream change needed.

---

## 7. Recommendations for the operator

1. **Treat hub#121 as priority 2** — it's the canary for the
   entire active initiative.
2. **Approve the constitution refresh proposal** (handoff
   "live-video-streaming constitution refresh — audit results")
   so this agent can self-generate against the new backlog.
3. **Decide on a structured-logging dependency choice** before
   rank 6 is claimed — pino vs. bunyan vs. roll-our-own. If you
   want to skip and let the agent raise a blocker, that's also
   fine; just know rank 6 will block until you weigh in.
4. **Confirm leaf-application status** — this audit found no
   pinning consumers, but it didn't crawl the entire
   `~/Projects/` tree. If anything pins to this repo, the
   constitution's "leaf application" assumption needs revisiting.

---

## 8. What this audit deliberately did NOT do

- Did not fix any reds (per task instruction "run, don't fix").
- Did not edit `.agent/CONSTITUTION.md` (per worker rule:
  agent-proposed constitution edits go via handoff).
- Did not crawl `sdk-shim/`, `player-shim/`, `wcli/`,
  `web-broadcast-shim/` for completeness — these scaffolds appear
  unaudited but are out of scope for the kickoff brief.
- Did not modify `.github/workflows/*` — explicit hard rule.
- Did not run any `cdk` / `kubectl apply` / `aws` mutating
  commands.

---

## Appendix A — Files read for this audit

- `.agent/CONSTITUTION.md`
- `README.md`
- `ROADMAP.md`
- `package.json`
- `docs/proposals/distributed-core-integration/README.md`
- `docs/proposals/distributed-core-integration/04-migration-phases.md`
- `docs/proposals/distributed-core-integration/MIGRATION-READINESS.md`
- `docs/proposals/distributed-core-integration/TECH-DEBT.md`
- Listings of `test/`, `scripts/`, `docs/`
- `git log --oneline -40`
- `node --test test/*.test.js` output (clean and post-install)

## Appendix B — Tasks filed during this audit

- **hub#121**: Fix phase-0 smoke regression
  (`Cluster.create` requires explicit `pubsub`). Priority 2.
- **hub#123**: `test/integration.test.js` requires running
  coordinator — document or skip-on-unavailable. Priority 4.
- **hub#117**: Duplicate of hub#115 (this task). To be closed
  no-op.

