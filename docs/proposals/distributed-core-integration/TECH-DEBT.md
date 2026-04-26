# Tech Debt — Phase 0 Reconcile

**Created:** 2026-04-25 · **Origin:** post-merge of 8 parallel agent
landings (`feat/graceful-drain` → `main`, fast-forward).
**Updated:** 2026-04-25 (post-consolidation pass).

> **Status snapshot.** Twelve items resolved or addressed during the
> consolidation pass: TD-2, TD-3, TD-4, TD-6, TD-9, TD-10, TD-14,
> TD-15, TD-16, TD-17 (full), TD-19; TD-5 partial; TD-1 documented
> as resolved-by-rebuild. Outstanding: TD-7 (S3, phase 4), TD-8
> (workers, phase 3 — upstream Tier 1 fixes shipped at `ddfc729`,
> our wiring pending phase 3), TD-18 (per-phase wiring, expected),
> TD-20 (peerLoadProvider — landed in `<peer-load>`).
>
> **Phase-0 status (2026-04-26):** distributed-core installed via
> `file:` link (`d327eae`); `src/cluster/kernel.js` + `src/app.js`
> boot wiring landed (`27709e0`) behind `COORDINATION_KERNEL=off`;
> smoke test 3/3 passing; pre-phase-2 baselines locked in
> (`a7c4726`): TTR-after-pod-kill >60s, rolling-restart silent-
> failure at 17s, scale-up 0/6 placement to new pod. Phase 0 is
> mostly done — only the kernel-events → `dcore_*` metric bridge
> remains, and that gets wired in phase 1 alongside the membership
> swap.

This file catalogues every known piece of debt or open question that
the parallel landing of `MIGRATION-READINESS.md` gaps §1, §3, §4, §6,
§9, §10, §11, §14 surfaced. It is the running ledger; pick items off
in subsequent sessions.

The format mirrors `MIGRATION-READINESS.md`: severity, what, where,
proposed next action, gating phase (if any).

---

## Bugs found during reconcile

### TD-1. `prom-client` missing from current Tilt image — **RESOLVED-BY-REBUILD 2026-04-25**

**Found by:** §14 doctor.sh check. Tag tested:
`live-streaming/sfu:tilt-a91e2ef4c0d8d168`. `node -e "require('prom-client')"`
inside the container fails with `MODULE_NOT_FOUND`.

**Why this matters:** `/metrics` (already wired in `src/observability/`)
silently degrades; cluster-state metrics added in §10 will export
zeros forever rather than failing loudly. Same defect class as the
original prom-client incident we patched defensively.

**Resolution:** investigated and confirmed not a code defect. The
cached images that triggered the doctor.sh failure (`tilt-a91e2ef4...`)
were built before commit `8714b9f` (2026-04-20), which was when
`prom-client` was added to `package.json`. The current Dockerfile
correctly installs it via `npm install --omit=dev`, and the
package-lock.json has it pinned at `^15.1.3`.

`src/observability/cluster-metrics.js` and `src/observability/metrics.js`
both have defensive try/catch imports with no-op stubs, so a
hypothetical missing dep doesn't crash the process — it just
silences `/metrics`.

**Next action:** the next `tilt up` rebuild will pick up the new
package.json (modified in `52c8866`) and produce an image with
prom-client present. Re-run `hack/doctor.sh` to confirm green.

**Gates:** none — code is correct; cached images are simply stale.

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

### TD-6. §5 fencing / claim-epoch — **RESOLVED 2026-04-25 (counter-only)**

**Resolution:** commit `59af1e8` adds monotonic claim-epoch fencing.
`ChannelOwnership.claim()` now `INCR`s `channel:epoch:<arn>` and
returns `{ ok, epoch }`. New helpers: `currentEpoch()`,
`validateEpoch(arn, presented)`. Recording records are stamped with
`record.claimEpoch`; the façade exposes `coordination.currentEpoch`
and `coordination.validateEpoch`. Six unit tests in
`test/channelOwnership-epoch.test.js`.

`validateEpoch` increments
`dcore_router_duplicate_claim_total` on stale-stamp detection — the
split-brain canary is now visible in `/metrics` even pre-phase-2.

**Remaining (phase 2):** writers don't yet REJECT stale-epoch
operations — full enforcement (drop stale fan-out, reject stale
recording metadata at read time) lands when ResourceRouter does.
The current counter-only path is a soft canary; phase 2 makes it
hard fail.

**Gates:** phase 2 enforcement.

---

### TD-7. §7 S3 recording storage — **strong, phase 4 (MinIO chosen 2026-04-25)**

Recordings still pinned to pod-local `/tmp/recordings` (emptyDir).
`findRecordingOwner` in §1 façade points at the stamped pod; if that
pod is dead, downloads 404. Phase 4 of the migration plan moves this
to S3-compatible object storage.

**Decision:** **MinIO in-cluster.** Operator preference — keeps the
deployment one-cluster, no IAM/billing dependency, and lets us
exercise the S3 path against synthetic traffic in Tilt without a
cloud loop. Manifest goes under `k8s/base/minio.yaml`; `S3Store.js`
uses `@aws-sdk/client-s3` against a MinIO endpoint URL.

**Next action:** size 5 days. Add `k8s/base/minio.yaml`,
`src/recording/S3Store.js`, S3-shaped recording-list entries, signed
URL helper. Migration of existing emptyDir recordings is best-effort
(declared lossy in the cutover).

**Gates:** phase 4.

---

### TD-8. §8 worker contract — **strong, phase 3**

No leader-elected workers exist yet. The four planned (metrics
aggregator, thumbnail GC, recording re-indexer, cleanup scheduler)
require an idempotency contract written first. See `04-migration-phases.md`
phase 3.

**Contract clauses — SHIPPED upstream 2026-04-26 (commit `ddfc729`):**

Tier 1 fixes landed in `distributed-core` with all three clauses we
asked for plus the shared-router fix:

- `ClusterLeaderElection.ownsRouter` (default `true` for backward
  compat). `Cluster.election()` forces `false` so facade-managed
  elections share the router safely. Resolves the
  `ClusterLeaderElection.ts:50-63` shutdown bug where the first
  election to `stop()` tore down the router under the others.
- `AutoReclaimPolicy.onReclaim` async hook with all three contract
  clauses we requested:
  - **Ordering**: hook runs after registry claim, before
    `reclaim:succeeded` event.
  - **Throw rollback**: hook throw → `reclaim:failed` emitted, just-
    claimed resource released, next jittered attempt retries.
  - **Async**: hook returns Promise; policy awaits before emitting.

7 new upstream tests, 127 suites / 2,122 tests green.

**What this means for us:**

- Phase 3 (4 leader-elected workers — metrics aggregator, thumbnail
  GC, recording re-indexer, cleanup scheduler) works on a single
  shared router. No registry proliferation, no shutdown bug.
- Phase 2 reclaim handlers in `src/mesh/MeshPipeManager.js` and
  `src/recording/CleanupBridge.js` can drop the planned explicit
  `lock.acquire()` line — the lock re-acquisition lives in the
  `onReclaim` hook now.

Awaiting npm publish; the publish-watcher routine
(`trig_01Vq3MfixgGfqiJMv53VsGuf`) picks up the version on its next
fire after publish.

**Next action:** size 2 days for contract + first worker (metrics
aggregator). Fold the two clauses above into the contract doc and
the example worker.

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

### TD-10. §13 mesh "lower-id initiates" overlap — **RESOLVED 2026-04-25**

**Resolution:** existing `MeshPipeManager.ensurePipe()` was already
idempotent via the `this.inflight` Map and the early-return on
`this.pipes.has(remote.id)`. Commit `ca31be8` adds a header
documentation block describing the contract and two unit tests in
`test/meshpipe-idempotency.test.js`:

1. Concurrent `ensurePipe(remote)` calls return the same in-flight
   promise (asserted via mocked HTTP call counter showing exactly 1
   handshake regardless of concurrency).
2. Repeated `ensurePipe(remote)` after settle returns the existing
   pipe synchronously, no second handshake.

Phase 2 router listeners can call `ensurePipe` freely without
coordinating with the lower-id `_scan()` loop.

**Gates:** none.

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

### TD-14. cluster-metrics defines metrics with no wiring — **RESOLVED 2026-04-25 (pre-kernel)**

**Resolution:** commit `96045b3` wires `dcore_*` metrics to the
current Redis-backed coordination state in the existing 5s
`startStatsReporting` loop:

- `dcore_cluster_size` ← `redisMesh.getActiveNodes().length`
- `dcore_failure_node_status{node}` ← 2 (ALIVE) for every active
  node; pre-kernel can't distinguish SUSPECT/DEAD
- `dcore_router_owned_locally` ← `channelOwnership.list().length`

**Remaining (phase 1+):** swap the source from Redis-backed reads to
`distributed-core` `ClusterManager`/`FailureDetector`/`ResourceRouter`
events. The metric names + labels stay; only the data source
changes. `dcore_lock_held_locally`, `dcore_election_leader`,
`dcore_router_orphaned_total` stay at zero until distributed-core's
lock + election + auto-reclaim primitives are wired in phase 2/3.

**Gates:** none for the pre-kernel wiring; phase 2 for full coverage.

---

### TD-15. Validate scripts use placeholder budgets — **DOCUMENTED 2026-04-25**

**Resolution:** commit `3a81eae` adds `scripts/VALIDATE-BUDGETS.md`
which tracks per-phase target SLOs for each validate-*.sh and
prescribes how budgets tighten as phases land. Today's defaults
remain in place (TTR_BUDGET=60s for pod-kill, etc.); the doc is the
running record of "what should the next budget be".

**Remaining:** at each phase landing, update both the script default
and the table in VALIDATE-BUDGETS.md.

**Gates:** rolls into each phase.

---

### TD-16. `gracefulShutdown` doesn't release distributed-core resources — **HOOK ADDED 2026-04-25**

**Resolution:** commit `9854f84` adds an explicit phase-0 hook block
in `src/cluster/lifecycle.js` Step 1b showing the exact calls a
phase-0 implementer needs to add: `router.releaseAll()`,
`election.deposeAll()`, `lock.releaseAll()`, and
`cluster.signalLeaving()` (so peers don't have to wait out
`FailureDetector.deadTimeout`). Pre-kernel this is documentation;
the missing-deps path is already tolerated by lifecycle.test.js.

**Remaining:** when phase 0 lands the kernel, populate the block.

**Gates:** phase 0.

---

### TD-17. Health check doesn't probe Redis or ffmpeg — **RESOLVED 2026-04-25**

**Resolved (Redis):** `/api/health` now does a `redisMesh.client.ping()`
under the same 1s timeout + 2s cache window as the worker probe
(commit `8181e5a`). On Redis failure: `503` with `failedDep:'redis'`
and the underlying error reason.

**Resolved (ffmpeg):** commit `9b78546` adds
`RecordingManager.ffmpegSnapshot()` returning per-arn entries
{ arn, pid, killed, exitCode, age_ms } for spawned ffmpeg children
that are still nominally running. `/api/health` includes an
`ffmpeg: [...]` array in the happy-path response. Informational
only — does NOT fail health on a deadlocked ffmpeg because that's
hard to detect from a single sample. Operators correlate the snapshot
against recording-rate metrics in Grafana to decide intervention.

**Gates:** none.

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

### TD-20. `peerLoadProvider` for upstream `RebalancePolicy` — **strong, phase 3**

**Origin:** cross-team round trip with the `distributed-core` agent
on 2026-04-25. The new upstream `RebalancePolicy` requires a caller-
provided `peerLoadProvider()` that returns a `Map<nodeId, totalLoad>`
for cluster-mean computation. Without it, the policy degrades to a
no-op + warning.

**Why this matters:** phase 3 of the migration plan flips the default
placement to `HashPlacement` and turns on `RebalancePolicy`. Without
`peerLoadProvider` wired, rebalancing is silently disabled — the
metric-mean comparison literally cannot run.

**Proposed wiring:**

1. Each pod writes `peer-load:<nodeId>` HASH to Redis every 5s with
   fields `{egressBps, channelCount, cpuPct, ts}`. Reuse the
   existing `startStatsReporting` loop in `src/app.js`.
2. `peerLoadProvider()` reads all `peer-load:*` keys, filters by
   `now - ts < 30s`, returns `Map<nodeId, totalLoad>` where
   `totalLoad = egressBps`.
3. `loadFn(arn)` is the per-resource cost: sum of consumer bitrates
   for that ARN from `transportManager.getProducerStats()`.

**Effort:** ~0.5 day. Two new functions plus a Redis hash schema;
no kernel-level changes needed.

**Gates:** phase 3.

---

### TD-19. Façade `cleanup.*` methods bypass admin endpoints — **RESOLVED 2026-04-25**

**Resolution:** commit `3a39d9b` adds `bindCleanup(deps)` to
`src/api/admin/cleanup.js` returning `{dryRun, pruneNodes,
pruneRecordings}`, exports the underlying helpers
(`pruneStaleNodes`, `pruneOrphanRecordings`) for direct callers, and
wires `deps.cleanup = bindCleanup(deps)` in `src/app.js` immediately
before `buildCoordination` runs. The façade's `coordination.cleanup.*`
methods now route through this shim instead of throwing
`COORDINATION_NOT_WIRED`. Same code paths the HTTP admin endpoints
use — one seam, two callers.

**Gates:** none. Phase 3 leader-elected cleanup workers can call
through `coordination.cleanup.*` for a uniform interface.

---

## Triage summary

| Item  | Status                        | Severity | Gates | Effort |
|-------|-------------------------------|----------|-------|--------|
| TD-1  | **resolved-by-rebuild**       | —        | —     | next `tilt up` |
| TD-2  | **resolved**                  | —        | —     | — |
| TD-3  | **resolved**                  | —        | —     | — |
| TD-4  | **resolved**                  | —        | —     | — |
| TD-5  | partial                       | strong   | 2     | 1 day remaining |
| TD-6  | **resolved (counter-only)**   | —        | 2     | enforcement at phase 2 |
| TD-7  | open                          | strong   | 4     | 5 days |
| TD-8  | upstream-unblocked, ours pending | strong   | 3     | 2 days (post-publish) |
| TD-9  | **resolved (opt 1)**          | —        | —     | — |
| TD-10 | **resolved**                  | —        | —     | — |
| TD-11 | doc                           | —        | —     | none |
| TD-12 | doc                           | —        | —     | none |
| TD-13 | doc                           | —        | —     | none |
| TD-14 | **resolved (pre-kernel)**     | —        | 2     | full coverage at phase 2 |
| TD-15 | **documented**                | —        | each  | tighten per phase |
| TD-16 | **hook added**                | —        | 0     | wire at phase 0 |
| TD-17 | **resolved**                  | —        | —     | — |
| TD-18 | expected                      | —        | each  | rolls into each phase |
| TD-19 | **resolved**                  | —        | —     | — |
| TD-20 | open                          | strong   | 3     | 0.5 day |

## Recommended unblock order (post-consolidation)

The consolidation pass closed everything actionable without the
distributed-core kernel actually being present. What remains is
either:

- **Resolves itself on next `tilt up`:** TD-1 (image rebuild). Run
  `hack/doctor.sh` to confirm.
- **Phase-3 work (workers + idempotency contract):** TD-8.
- **Phase-4 work (S3 recording storage):** TD-7.
- **Phase-by-phase wiring:** TD-18 (feature flags), TD-15 (validate
  budgets), TD-14 full coverage, TD-16 enable kernel hook,
  TD-5 full WHIP/WHEP migration, TD-6 enforcement.

**Next session:** rebuild image, run validate scripts to re-baseline,
then start phase 0 of `04-migration-phases.md` (kernel boot).
