# distributed-core improvement audit — 2026-05-06

**Reviewer:** distributed-core-2 (hub#1891, post-dispatched-queue drain)
**Scope:** read-only inspection of repo state to refresh the self-driven backlog.
**Output:** this report + follow-up hub tasks (see §4).

---

## §1. Snapshot

| Item | Value |
|---|---|
| Latest tag / `package.json.version` | `v0.14.2` |
| Most-recent commit (dc2 branch) | `feb5798` (test: raft error classes) |
| Test surface (`npm test`) | **4859 passed / 13 skipped / 326 suites — green** |
| `tsc --noEmit` | clean |
| Working tree | clean (untracked helm/dashboard artifacts only) |
| Branch | `distributed-core-2` (sibling worktree) |
| Self-driven cap usage today | ~12 / 30 |

**vs. last audit (2026-05-01):** test count up 533 (4326 → 4859 passed); suites up 31 (295 → 326). The unit test wave has been productive.

---

## §2. Phase status

### k8s-cleanup dispatch — nearly complete, 3 tasks blocked

The full R1–R10 removal track is mapped in `docs/migration/parallel-infra-removal.md`.
Current status:

| Track | Status |
|---|---|
| Deprecation wave (R1–R9): all symbols `@deprecated` + `warnOnceDeprecated()` | **DONE** |
| Deletion wave (most files): ApiRouter, SidecarAgent, ProcessManager, ManagedServiceOrchestrator, MetricsAggregator, MetricsTimeSeriesStore, WebSocketBroadcaster, TokenManager, ControlPlaneServer deleted | **DONE** |
| hub#1673 — final delete of `src/controlplane/` directory | **BLOCKED** (waiting on hub#1672) |
| hub#1672 — move surviving files to spin-off repo | **BLOCKED** (waiting on operator spin-off approval, proposal_id=4, blocker_id=163) |
| hub#1736 — Tilt/Helm namespace migration | **BLOCKED** (waiting on orchestrator k8s-ns ADR, hub#1735) |

The only action required from this agent: wait for operator decisions on the three blocked tasks. No code work can be done until the operator approves the spin-off proposal and the k8s-ns ADR lands.

### Pipeline enhancements — DONE

- hub#1687 (per-attempt retry events from execAction) — **DONE**, commit 804ab68
- hub#1688 (shared retry helper for execLLM/execTransform) — **DONE**, commit 9410622

These unblocked the websocket-gateway's durable-execution attempt-history work.

---

## §3. Top findings

### F1. Two parallel workers create duplicate no-op tasks in the unit test domain.

Both `distributed-core` (main) and `distributed-core-2` (this worktree) are self-driving unit test tasks in the same session. This led to 5 consecutive no-ops in this worktree's session (tasks #1877, #1880, #1881, #1884, #1885) where the grepping approach identified "untested" source files that turned out to have tests under differently-named test files. The main agent (dc) is better positioned to identify genuine gaps since it has the merged state; dc2 should defer unit-test self-generation to dc when both are running.

**Recommendation:** Add a coordination note to the constitution: when dc2 is active alongside dc, dc2 should prefer non-test self-driven work (docs, audits, handoffs) to avoid no-op churn in the test domain.

### F2. The constitution's "Current phase" section is stale.

`.agent/CONSTITUTION.md` still describes the phase as "Active k8s-cleanup + pipeline enhancements." Both pipeline enhancements (#1687-#1688) are done, and the k8s-cleanup dispatch queue is drained except for 3 blocked tasks awaiting operator decisions. The self-driven backlog placeholder ("Currently no self-driven items are queued") is now the true state, but the surrounding context doesn't reflect the near-completion of the dispatch queue.

### F3. The dc2 worktree has 2 new test commits not yet merged to main.

`cc1f542` (ConsensusQuorumStrategy + RoleBasedQuorumStrategy, 52 tests) and `feb5798` (3 Raft error property tests) are on the `distributed-core-2` branch. The main `distributed-core` agent's last merge from dc2 was at `ea7c8c1` (earlier this session). These commits need a merge to surface in `origin/main` for consumers.

### F4. No new cross-repo asks are pending.

Recent activity shows `websocket-gateway` actively adding test coverage for its own pipeline code; `live-video-streaming` self-driving unit tests; `vnl-ads` similarly. None have surfaced new library gaps. The gateway's standing asks (DC-FR-1 metrics threading, DC-FR-2 `createCluster` return type) were logged for v0.11 and still have no pull signal — keep parked.

### F5. Unit test coverage is now dense in the core areas but sparse in connections/routing.

After the May 1 + May 6 unit test waves, coverage is strong in: cluster/quorum, cluster/raft, cluster/entity, messaging/queue, persistence/*, identity, pipeline. Sparse areas remaining:

| Area | Files without unit test import | Likely testable? |
|---|---|---|
| `src/connections/` | ConnectionManager, ConnectionPool, WebSocketAdapter | High complexity, probably integration territory |
| `src/frontdoor/defaults.ts` | Yes (78 LOC) | Low complexity, testable |
| `src/cluster/aggregation/StateAggregator.ts` | Yes (734 LOC) | Large; would exceed 150 LOC test cap |
| `src/cluster/delta-sync/DeltaSync.ts` | Covered by integration tests | Accept as integration-tested |

The one actionable item: `src/frontdoor/defaults.ts` (78 LOC) — exports default config values, easy to snapshot-test.

---

## §4. Follow-up task proposals

| # | Title | Priority | Scope |
|---|---|---|---|
| A | Constitution refresh — update current phase + sibling-coordination note | P2 | S |
| B | Handoff to dc agent: merge dc2 branch commits to main | P2 | S |
| C | Unit tests for `frontdoor/defaults.ts` (78 LOC, exports default configs) | P4 | S |

**NOT filed:** hub#119 (v0.14+ surface narrowing) and hub#126 (dependency upgrade) from the May 1 audit — these were filed as hub tasks then and their status should be checked rather than re-filed.

---

## §5. Acceptance check

- [x] Audit report at `docs/audits/2026-05-06-improvement-audit.md`
- [x] 3 follow-up proposals listed (within 3–6 range)
- [x] Stayed inside this repo (no cross-repo edits)
- [x] No fixes attempted — every finding becomes a follow-up task
