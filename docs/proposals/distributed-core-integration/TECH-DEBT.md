# Tech Debt — Phase 0 Reconcile

**Created:** 2026-04-25 · **Origin:** post-merge of 8 parallel agent
landings (`feat/graceful-drain` → `main`, fast-forward).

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

### TD-2. Coordination façade throws `COORDINATION_NOT_WIRED` for half its API — **strong**

**Source:** §1 façade at `src/cluster/coordination.js`.

**Why:** the façade exposes the full advertised API
(`claimChannel`, `releaseChannel`, `routeChannel`, `refreshChannel`,
`findRecordingOwner`, `cleanup.{dryRun,pruneNodes,pruneRecordings}`),
but the underlying services (`channelOwnership`, `cleanup`,
`findRecordingOwner` helper) **exist only in the working tree as
untracked files** — they were never committed in any prior session.
The façade therefore throws `COORDINATION_NOT_WIRED` for any method
whose backing service isn't on `deps`.

**Next action:** decide whether to commit the prior-session work in
`src/services/channelOwnership.js`, `src/api/admin/cleanup.js`,
`src/api/endpoints.js`, etc. (see TD-5). Once committed and wired
into `deps`, the façade lights up automatically without further
changes.

**Gates:** phase 2 (channel ownership refactor cannot ship until the
façade actually delegates somewhere).

---

## Working-tree state from prior sessions

### TD-3. Substantial uncommitted work pre-dates this session — **strong**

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

**Next action:** triage and commit in logical batches. Recommend at
least three separate commits:
1. `ui/` + `public/admin/{dashboard,shared,studio,watch.html}` — the
   React SPA port.
2. `k8s/base/` + `k8s/overlays/` + `k8s/dtls-cert.yaml` — the
   manifest restructure.
3. `src/services/channelOwnership.js`, `src/api/admin/cleanup.js`,
   `src/api/endpoints.js`, `src/observability/metrics.js`,
   `test/cluster-metrics.test.js` — the cluster work that the §1
   façade depends on.

The remaining loose modifications (Dockerfile, package.json, etc.)
are smaller and can ride along with the most relevant batch.

**Gates:** TD-2 (façade needs the services committed).

---

### TD-4. Four stale agent worktrees — **nice**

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

**Next action:** for the three merged agent worktrees, run
`git worktree remove --force .claude/worktrees/agent-<id>` then
`git branch -D worktree-agent-<id>`. The `a43a1c29` worktree contains
unrelated Phase G work and should be reviewed before deletion.

---

## Carried-over migration items not yet addressed

### TD-5. §2 WHIP/WHEP refactor — **blocker for phase 2**

The handlers in `src/api/channels/whip.js` and
`src/api/channels/whep.js` still call channel ownership directly
(via the working-tree-only `channelOwnership.js`). They have not been
refactored to use the façade or to handle `ResourceRouter`-shaped
return values.

**Next action:** size 2 days. Depends on TD-3.

**Gates:** phase 2.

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

### TD-9. §12 TypeScript toolchain — **nice, optional**

`distributed-core` is TypeScript with `.d.ts`. This project is plain
JS. Consumers lose IDE autocomplete and runtime-only checking.

**Next action:** size 0.5–3 days. Recommended option: add
`jsconfig.json` with `"checkJs": true` for the `src/cluster/` boundary
files only.

**Gates:** none (purely tooling).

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

### TD-17. Health check doesn't probe Redis or ffmpeg — **nice**

`/api/health` (§6) exercises mediasoup workers but not Redis or
spawned ffmpeg child processes. A wedged Redis client or a deadlocked
ffmpeg can leave the pod "healthy" by mediasoup's measure but unable
to do real work.

**Next action:** add Redis `PING` and an ffmpeg-process inventory
check to the health probe. Cache the verdict the same way (2s
window).

**Gates:** nice-to-have, can ride with phase 1.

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

## Triage summary

| Item | Severity | Gates phase | Effort |
|---|---|---|---|
| TD-1  | blocker | 1 | half-day rebuild |
| TD-2  | strong  | 2 | depends on TD-3 |
| TD-3  | strong  | 2 | 2–4h triage + commit |
| TD-4  | nice    | — | 15 min cleanup |
| TD-5  | blocker | 2 | 2 days |
| TD-6  | blocker | 2 | 1 day |
| TD-7  | strong  | 4 | 5 days |
| TD-8  | strong  | 3 | 2 days |
| TD-9  | nice    | — | 0.5–3 days |
| TD-10 | watch   | 2 | 0.5 day |
| TD-11 | doc     | — | none |
| TD-12 | doc     | — | none |
| TD-13 | doc     | — | none |
| TD-14 | strong  | 1 | rolls into phase 1 |
| TD-15 | nice    | n/a | 30 min per phase |
| TD-16 | strong  | 0 | rolls into phase 0 |
| TD-17 | nice    | 1 | 0.5 day |
| TD-18 | expected| each | rolls into each phase |

## Recommended unblock order

1. **TD-1** — rebuild image so metrics work (half-day, blocker for phase 1).
2. **TD-3** — commit the working-tree work (2–4h triage; unblocks TD-2 and TD-5).
3. **TD-4** — clean up worktrees (15 min, hygiene).
4. **TD-2** — verify façade lights up after TD-3 lands.
5. Then phase 0 → phase 1 per `04-migration-phases.md`.

After these four, the project is in a clean state to start phase 0
proper.
