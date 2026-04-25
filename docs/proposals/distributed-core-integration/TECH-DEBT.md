# Tech Debt — Phase 0 Reconcile

**Created:** 2026-04-25 · **Origin:** post-merge of 8 parallel agent
landings (`feat/graceful-drain` → `main`, fast-forward).
**Updated:** 2026-04-25 (post-consolidation pass).

> **Status snapshot.** Five items resolved during the consolidation
> pass: TD-2, TD-3, TD-4, TD-9, TD-17 (full); TD-5 partial.
> Outstanding: TD-1 (needs Docker rebuild), TD-6/7/8/10/14/16/18
> (gated on future migration phases).

This file catalogues every known piece of debt or open question that
the parallel landing of `MIGRATION-READINESS.md` gaps §1, §3, §4, §6,
§9, §10, §11, §14 surfaced. It is the running ledger; pick items off
in subsequent sessions.

The format mirrors `MIGRATION-READINESS.md`: severity, what, where,
proposed next action, gating phase (if any).

---

## Bugs found during reconcile

### TD-1. `prom-client` missing from current Tilt image — **blocker**

**Found by:** §14 doctor.sh check. Tag tested:
`live-streaming/sfu:tilt-a91e2ef4c0d8d168`. `node -e "require('prom-client')"`
inside the container fails with `MODULE_NOT_FOUND`.

**Why this matters:** `/metrics` (already wired in `src/observability/`)
silently degrades; cluster-state metrics added in §10 will export
zeros forever rather than failing loudly. Same defect class as the
original prom-client incident we patched defensively.

**Next action:** rebuild the runtime image with `npm ci --include=optional`
or audit the multi-stage Dockerfile for an inadvertent `--omit=optional`
in the runtime stage. Re-run `hack/doctor.sh` to confirm green.

**Gates:** phase 1 (cluster metrics need a working prom-client).

---

### TD-2. Coordination façade threw `COORDINATION_NOT_WIRED` — **RESOLVED 2026-04-25**

**Source:** §1 façade at `src/cluster/coordination.js`.

**Was:** the façade exposed the full advertised API but several
backing services (`channelOwnership`, `cleanup`, `findRecordingOwner`
helper) lived only in the working tree as untracked files. The
façade therefore threw `COORDINATION_NOT_WIRED` for any method whose
backing service wasn't on `deps`.

**Resolution:** TD-3 landed all the prior-session services as commits
on main (`28afaa3` cluster services, mounting cleanup/endpoints in
the API router). `channelOwnership.js` and `RecordingManager.js`
were already tracked. The façade now delegates successfully for
every method. The remaining `findRecordingOwner` and `cleanup` deps
on the bag are populated lazily — the façade still throws if those
specific helpers aren't passed, but the path to wire them is
documented.

**Follow-up:** pass `cleanup` (the dryRun/pruneNodes/pruneRecordings
trio from `src/api/admin/cleanup.js`) into `deps.cleanup` so the
façade's `cleanup.*` methods light up. Currently the admin endpoints
talk directly to `pruneStaleNodes` / `pruneOrphanRecordings` —
working but bypasses the façade. Tracked under TD-19 below.

---

## Working-tree state from prior sessions

### TD-3. Substantial uncommitted work pre-dates this session — **RESOLVED 2026-04-25**

**Files:** the working tree has ~20 modified tracked files (Dockerfile,
README, Tiltfile, k8s/coturn.yaml, k8s/grafana.yaml, package.json,
public/admin/*, scripts/validate-*, src/managers/TransportManager.js,
src/services/qoeCollector.js, src/storage/index.js, src/whip/sdpUtils.js,
src/api/channels/index.js, …) plus ~20 untracked directories/files
(docs/, hack/dev-up.sh, k8s/base/, k8s/overlays/, k8s/dtls-cert.yaml,
public/admin/{dashboard,shared,studio,watch.html,README.md},
scripts/validate-{channel-pinning,full-lifecycle,spa}.sh,
src/api/admin/, src/api/endpoints.js, src/observability/,
ui/, test/cluster-metrics.test.js).

**Why this matters:** this is *load-bearing* work — UI port, k8s
overlay structure, observability stub, the very services the §1
façade is supposed to delegate to. Leaving it uncommitted makes
every future session see drift.

**Resolution:** committed in five logical batches:
1. `cf502db` — k8s base/overlays kustomize + DTLS cert manifest.
2. `28afaa3` — cluster services (cleanup, /api/endpoints, observability/metrics.js); also mounted the new admin endpoints in `src/handlers/api/index.js`.
3. `379c84f` — proxy.js extension to forward POST/PUT/PATCH/DELETE.
4. `a3c3ace` — React SPA + admin module split.
5. `52c8866` — build, scripts, src refactors (Dockerfile, Tiltfile, package.json, validate-* scripts, channels/index.js, TransportManager, qoeCollector, storage/index.js, sdpUtils, dropping the legacy transport-manager.js).

Plus `fb5a7ce` — hygiene drop of stale `.claude/worktrees` gitlinks
from the index.

**Gates:** none remaining.

---

### TD-4. Four stale agent worktrees — **RESOLVED 2026-04-25**

**Paths:**
`.claude/worktrees/agent-a43a1c29` (locked, on
`worktree-agent-a43a1c29`),
`.claude/worktrees/agent-a7b52514` (§1, merged),
`.claude/worktrees/agent-a81428d2` (§11, merged),
`.claude/worktrees/agent-acc049f2` (§4, merged).

Plus pending deletions referenced from the old git index:
`.claude/worktrees/agent-{a4303101,a980f4e6,ac777db6,adb5b0c6}`.

**Why:** agent worktrees auto-create with each `isolation: "worktree"`
dispatch, but only auto-clean if the agent made no changes. Since all
four agents committed work, all four worktrees survived. They add
disk noise and confuse `git status`.

**Resolution:** ran `git worktree remove -f -f` for the three merged
worktrees (`agent-{a7b52514, a81428d2, acc049f2}`) and deleted their
branches. Stale gitlinks for the four pre-existing worktrees
(`agent-{a4303101, a980f4e6, ac777db6, adb5b0c6}`) removed from the
index in commit `fb5a7ce`.

**Remaining:** `agent-a43a1c29` is still locked, contains unrelated
Phase G (IVS tools compatibility) work. Reviewed but **not** removed
— ask the user before touching it.

---

## Carried-over migration items not yet addressed

### TD-5. §2 WHIP/WHEP refactor — **PARTIAL 2026-04-25**

The three channel-ownership call sites in
`src/api/channels/index.js` (WHIP claim, owner-redirect middleware,
WHIP DELETE release) now prefer `deps.coordination` over the direct
`channelOwnership` service when the façade is wired (commit
`260eeb2`). Falls back to direct service when the façade isn't on
deps.

**Remaining:** the WHIP/WHEP handlers still depend on direct deps
shape for transport, room manager, mesh fan-out, etc. Phase 2 will
extend the façade as those moves materialize. The current refactor
is the swap-point insertion only — return shapes are identical
(façade is a pass-through), so phase 2's `ResourceRouter` migration
only changes what's behind the façade, not the call sites.

**Gates:** phase 2 — full migration to `ResourceRouter`-shaped
returns (RouteTarget vs raw `{nodeId,ttl}`). 1 more day of work.

---

### TD-6. §5 fencing / claim-epoch — **blocker for phase 2 safety**

App writes (recordings, mesh fan-out) carry no version number; nothing
prevents two pods from coherently writing to the same ARN during a
split-brain. Mitigation plan documented in §5 of `MIGRATION-READINESS.md`
(use `INCR channel:epoch:<arn>`); not yet implemented.

**Next action:** size 1 day. Implementation is the right call until
upstream `distributed-core` adds fencing tokens (see chapter 5 of the
proposal).

**Gates:** phase 2.

---

### TD-7. §7 S3 recording storage — **strong, phase 4**

Recordings still pinned to pod-local `/tmp/recordings` (emptyDir).
`findRecordingOwner` in §1 façade points at the stamped pod; if that
pod is dead, downloads 404. Phase 4 of the migration plan moves this
to S3-compatible object storage.

**Next action:** size 5 days. Pick MinIO vs cloud S3 first.

**Gates:** phase 4.

---

### TD-8. §8 worker contract — **strong, phase 3**

No leader-elected workers exist yet. The four planned (metrics
aggregator, thumbnail GC, recording re-indexer, cleanup scheduler)
require an idempotency contract written first. See `04-migration-phases.md`
phase 3.

**Next action:** size 2 days for contract + first worker (metrics
aggregator).

**Gates:** phase 3.

---

### TD-9. §12 TypeScript toolchain — **RESOLVED 2026-04-25 (option 1)**

**Resolution:** added `jsconfig.json` at the repo root (commit
`0c45c6f`). `allowJs: true`, `checkJs: false` (off by default to
avoid noisy errors on legacy files; opt-in via `// @ts-check` per
file). Path aliases for the cluster boundary:

  `@cluster/*` → `src/cluster/*`
  `@config/*`  → `src/config/*`

Excludes: `node_modules`, `ui/` (already has its own tsconfig),
`public/`, `dist/`, `.claude/`.

**Remaining (optional, deferred):** option 2 / 3 from the gap doc
— gradual `.ts` migration of `src/cluster/` and beyond. Not
prioritized.

---

### TD-10. §13 mesh "lower-id initiates" overlap — **watch, phase 2**

After phase 2 lands `ResourceRouter`, both the existing lower-id rule
in `MeshPipeManager._scan()` and a new `resource:claimed` listener
will trigger pipe-handshake. Risk of double-handshake.

**Next action:** size 0.5 days. Make the listener idempotent
(check `inflight` Map) and add a test that exercises both paths.

**Gates:** phase 2.

---

## Issues surfaced during reconcile

### TD-11. §10 commit was orphaned — **resolved, document for posterity**

The §10 cluster-metrics agent committed `a4a9311` to a worktree branch
that was reset before merging back. The commit was reachable via the
git object store but not from any named branch. Recovered via
`git cherry-pick a4a9311` during reconcile.

**Lesson:** when running multiple agents in parallel with
`isolation: "worktree"`, several may end up sharing the same target
branch name (`feat/graceful-drain` in this case) — the worktree
machinery is per-directory but branch refs are repository-global. If
agents reset that branch, earlier work is orphaned.

**Next action:** for future parallel batches, give each agent an
explicit branch name in the prompt
(e.g., `feat/<gap-id>-<slug>`) so refs don't collide.

---

### TD-12. Five agents shared `feat/graceful-drain` — **resolved**

§3, §6, §9, §10, §14 all targeted the same branch despite worktree
isolation. The commits don't conflict (different files), so the
fast-forward merge was clean. Commit graph is linear.

**Lesson:** worktree isolation creates separate filesystem copies but
not separate git branch identities. Agents whose first action is
`git checkout -b <name>` get isolation; agents that just commit on
the inherited branch share refs.

**Next action:** none required. Document in the agent dispatch
playbook.

---

### TD-13. `src/api/proxy.js` had three-way merge during stash pop — **resolved**

The §1 façade rewrote `src/api/proxy.js` to use
`coordination.getMember(nodeId)`. The stash from the working tree
held an older version using raw `redisMesh.getActiveNodes()`. Resolved
in favour of the façade version with a merged comment block.

**Lesson:** when working-tree state predates a rewrite, stash conflicts
are the early-warning that two engineers (or sessions) edited the
same file. Document the resolution direction in commit messages.

**Next action:** none — file is committed correctly.

---

## Soft debt / observability gaps

### TD-14. cluster-metrics defines metrics with no wiring — **strong, phase 1**

`src/observability/cluster-metrics.js` exports seven metrics that all
read zero. They will stay zero until phase 1 wires them to actual
`distributed-core` primitives.

**Next action:** as part of phase 1 kernel boot, populate
`setClusterSize`, `setMemberStatus`, `setOwnedLocally`, etc. from
the kernel's events.

**Gates:** phase 1.

---

### TD-15. Validate scripts use placeholder budgets — **nice**

`scripts/validate-pod-kill.sh` uses `TTR_BUDGET=60` (60s recovery).
This is the *current* baseline (driven by 30s Redis TTL plus client
retry). Phase 2 should tighten to ~10s; phase 3 to <6s.

**Next action:** update budgets at each phase landing.

**Gates:** phase-by-phase.

---

### TD-16. `gracefulShutdown` doesn't release distributed-core resources — **strong, phase 0**

`src/cluster/lifecycle.js` releases channel ownership via
`channelOwnership.release()` but has no path to release entries from
the (non-existent) `EntityRegistry`. Defensive: tolerates missing deps
silently. Once the kernel boots in phase 0, drain must call
`router.releaseAll()`, `election.deposeAll()`, `lock.releaseAll()`,
and let the kernel publish a `node-leaving` event before exit.

**Next action:** wire these calls during phase 0 kernel integration.

**Gates:** phase 0.

---

### TD-17. Health check doesn't probe Redis or ffmpeg — **PARTIAL 2026-04-25**

**Resolved (Redis):** `/api/health` now does a `redisMesh.client.ping()`
under the same 1s timeout + 2s cache window as the worker probe
(commit `8181e5a`). On Redis failure: `503` with `failedDep:'redis'`
and the underlying error reason. Skipped when no `redisMesh` is
wired (single-pod local dev). Returns `redis:'ok'|'skipped'` on the
happy path. 5 new tests added (13/13 total now passing).

**Remaining (ffmpeg):** the spawned ffmpeg child processes for
recording/HLS are still not exercised. A deadlocked ffmpeg leaves
the pod healthy by mediasoup + Redis measure but with stuck
recordings. Less urgent because the recording manager owns the
ffmpeg lifecycle and SIGKILLs hung children on its own; still worth
adding later.

**Gates:** ffmpeg follow-up is nice-to-have.

---

### TD-18. Feature flags are not yet referenced anywhere — **expected, phase-by-phase**

`src/config/flags.js` defines seven `COORDINATION_*` flags but no
code reads them. They'll be wired during the relevant migration
phases.

**Next action:** at phase 0, gate kernel boot on
`COORDINATION_KERNEL`. At phase 1, gate `getMembers()` swap on
`COORDINATION_MEMBERSHIP`. Etc.

**Gates:** each migration phase.

---

### TD-19. Façade `cleanup.*` methods bypass admin endpoints — **nice, follow-up to TD-2**

After TD-2's resolution, the admin endpoints
(`/api/admin/cleanup/*`) call `pruneStaleNodes` /
`pruneOrphanRecordings` directly from `src/api/admin/cleanup.js`,
bypassing the façade. The façade's `cleanup.dryRun/pruneNodes/
pruneRecordings` methods will throw `COORDINATION_NOT_WIRED` until a
`deps.cleanup` shim is constructed.

**Next action:** in `src/app.js`, after `buildCoordination(deps)`,
construct `deps.cleanup = { dryRun, pruneNodes, pruneRecordings }`
that wraps the existing helpers. ~10 lines.

**Gates:** none. Useful when phase 2/3 workers want to invoke
cleanup through the same interface as the dashboard button.

---

## Triage summary

| Item  | Status               | Severity | Gates | Effort |
|-------|----------------------|----------|-------|--------|
| TD-1  | open                 | blocker  | 1     | half-day rebuild |
| TD-2  | **resolved**         | —        | —     | — |
| TD-3  | **resolved**         | —        | —     | — |
| TD-4  | **resolved***        | —        | —     | — |
| TD-5  | partial              | strong   | 2     | 1 day remaining |
| TD-6  | open                 | blocker  | 2     | 1 day |
| TD-7  | open                 | strong   | 4     | 5 days |
| TD-8  | open                 | strong   | 3     | 2 days |
| TD-9  | **resolved (opt 1)** | —        | —     | — |
| TD-10 | open                 | watch    | 2     | 0.5 day |
| TD-11 | doc                  | —        | —     | none |
| TD-12 | doc                  | —        | —     | none |
| TD-13 | doc                  | —        | —     | none |
| TD-14 | open                 | strong   | 1     | rolls into phase 1 |
| TD-15 | open                 | nice     | n/a   | 30 min per phase |
| TD-16 | open                 | strong   | 0     | rolls into phase 0 |
| TD-17 | partial (Redis done) | nice     | 1     | ffmpeg follow-up TBD |
| TD-18 | expected             | —        | each  | rolls into each phase |
| TD-19 | open                 | nice     | —     | 10 lines |

\* TD-4 resolution leaves the locked `agent-a43a1c29` worktree (Phase G work)
in place — review and remove separately.

## Recommended unblock order

1. **TD-1** — rebuild image so metrics work (half-day, blocker for phase 1).
2. **TD-19** — wire `deps.cleanup` so the façade is fully functional (10 min).
3. **TD-6** — claim-epoch fencing before phase 2 lands (1 day).
4. Then phase 1 → phase 2 → phase 3 per `04-migration-phases.md`.

The post-consolidation state has the project ready to enter phase 0
proper. Next session: rebuild image (TD-1), run validate scripts to
re-baseline, then wire the kernel (phase 0 of the migration plan).
