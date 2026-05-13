# distributed-core improvement audit — 2026-05-01

**Reviewer:** distributed-core agent (hub#116, audit-dispatch)
**Scope:** read-only inspection of repo state to refresh the
self-driven backlog.
**Output:** this report + 7 follow-up hub tasks (see §4).

The "user" of this report is the **operator deciding what work
distributed-core should pick up next**. Findings are framed in plain
English so the dashboard can show them without engineering context.

---

## §1. Snapshot

| Item | Value |
|---|---|
| Latest tag / `package.json.version` | `v0.12.0` |
| Most-recent commit | `ca4c181` (test/monitoring T12 dc_* metrics × formatPrometheus integration) |
| Commits since last operator-driven audit (`884ea5f`, 2026-04-30) | 1 |
| Test surface (`npm test`) | 4326 passed / 13 skipped / 295 suites — green |
| `tsc --noEmit` | clean |
| Working tree | clean, on `main`, even with `origin/main` |
| Constitution self-driven cap usage today | 2 / 30 (`#88` audit doc-hygiene + `#96` T12 × Prometheus) |
| Open dispatched tasks owned by `distributed-core` | 1 (this audit, `#116`) |

Big picture: the repo is in a healthy, post-v0.12.0 state. The
T6-Consumer-Groups unpark + T12 metrics + library-expansion-3 toolkit
have all landed. The dispatched queue has been drained for several
sessions, which is what prompted this audit.

---

## §2. Top findings (plain English)

### F1. The README and the `package.json` description are several versions stale.

The package.json describes this library as "Core library for
distributed *score* system" — a typo from a long-ago version that has
sat unfixed for many releases. The README's primitives table omits
every primitive shipped in library-expansion / library-expansion-2 /
library-expansion-3 (Envelope, Queue, BatchedQueue, DLQ, Inspector,
ConsumerGroup, OffsetStore, Assignor, ConsumerGroupMetrics — about
twenty additions). The README claims "~2 000 test cases across 158
suites"; the real number is 4326 / 295. It also references a
`docs/CLUSTER-READINESS-PLAN.md` file that doesn't exist, and shows a
GitHub Actions CI badge for a workflow that is intentionally disabled
across all worker repos. Anyone pulling this README right now gets a
materially wrong picture of what's in the box.

### F2. The constitution's "Current phase" north star is fully shipped.

`.agent/CONSTITUTION.md` still names hub#39-#42 (T6 Consumer Groups
unpark) as the current phase. All four shipped at v0.12.0. Self-driven
backlog items #1 (audit doc-hygiene) and #2 (Wave-3 audit M1-M10 cleanup)
are also closed. Tier-2 design queue items #1-#4 (the third backlog
ranked item) are likewise all in the codebase already (`ClusterScope`,
`hasSyncAdapter` canary, `applications.register`, public-types
PipelineRunSnapshot / PublicBusEvent). This is the document the agent
re-reads on every `/clear` to decide self-driven work — if it isn't
refreshed, future runs aim at things that already exist.

### F3. The CHANGELOG made a public v0.14+ commitment that nothing tracks.

The "Unreleased — public-surface narrowing notice" entry in `CHANGELOG.md`
promises consumers that six wildcard re-exports (F1–F6 in
`docs/audits/2026-04-30-consumer-facing-types-pass.md`) will be narrowed
in v0.14+. There is no hub task for this — and the prior audit was
explicitly written to *defer* the work to give consumers a migration
window. That window needs an actual deadline / task or it will silently
slip.

### F4. There are six tests that have been `describe.skip`-ed indefinitely.

`test/system/transport/transport-layer.test.ts` (congestion handling),
`test/system/state/state-persistence.test.ts` (crash-restart consistency
+ state synchronization), and `test/system/chaos/chaos-testing.test.ts`
(network chaos + node chaos + system recovery) all have `describe.skip`
blocks tagged "BLOCKED ON: \<fixture\>" — process-restart fixture,
multi-node sync fixture, socket back-pressure fixture, Jepsen-style
fault-injection harness. None of those fixtures has been built. These
are the kinds of tests that would exercise *real* distributed-systems
correctness; leaving them indefinitely skipped is a hidden gap.

### F5. Older audit docs sit unclosed.

`docs/audits/` has nine older audit reports from 2026-04-23 through
2026-04-25 (`code-quality.md`, `documentation.md`, `test-quality.md`,
`type-safety.md`, `state-of-repo-v0.2.0.md`, `pipeline.md`,
`cluster-primitives.md`, `messaging-transport.md`, `persistence.md`).
Each contains a list of findings. Many were superseded by Wave 1+2+3
shipping (the `2026-04-27-v0.3.3.md` closure table only covers Wave
3); the rest may have live items that should be queued. There is no
top-level index telling a reader which findings are still live.

### F6. Dev-dependency staleness.

`package.json` pins `@types/node ^18.x` (Node 18 reached EOL in April
2025), `eslint ^8.37.0` (ESLint 8 reached EOL October 2024 — v9 ships a
flat-config migration), and `@typescript-eslint/* ^5.57.0` (current is
v8, requires the ESLint v9 migration to land first). There is also no
`engines` field, so consumers don't get a Node-version compatibility
signal from the package itself. Nothing is broken today, but the gap
keeps growing.

---

## §3. Cross-repo signals (last 50 hub events)

No outstanding cross-repo asks land on distributed-core. The recent
activity is dominated by:

- **websocket-gateway** working through Path α (shared-services
  migration) — internal to the gateway, no library asks.
- **orchestrator** filing brew-roadmap tasks (#103-#112) for the
  hub itself — out of scope here.
- **live-video-streaming** (#115) and **videonowandlater** (#102)
  being onboarded — neither has surfaced library gaps yet.

The only recent library-relevant cross-repo handoff
(`websocket-gateway → distributed-core #40`, "scan confirms zero
breakage from #77's @deprecated markers") was already absorbed.

---

## §4. Backlog proposals (7 tasks)

Filed as hub tasks owned by `distributed-core`. Priority spread:
2×P1, 3×P2, 2×P3.

| # | Hub | Title | Priority | Scope | Pick this if… |
|---|---|---|---|---|---|
| 1 | hub#118 | `[distributed-core / agent]` Constitution refresh — current phase + backlog rebase | P1 | small | the next self-driven session should aim at real gaps, not shipped work |
| 2 | hub#119 | `[distributed-core / api]` v0.14+ surface narrowing — schedule + ship F1-F6 | P1 | medium-large | the CHANGELOG promise needs a real deadline |
| 3 | hub#120 | `[distributed-core / docs]` README + package.json refresh — fix drift, add primitives, remove stale refs | P2 | small | the public-facing surface should match reality before the next consumer evaluates |
| 4 | hub#122 | `[distributed-core / docs]` ROADMAP.md status sync — annotate shipped vs deferred for DC-1.1 through DC-6.3 | P2 | small | the gateway integration spec response needs to be readable end-of-session, not start |
| 5 | hub#124 | `[distributed-core / tests]` describe.skip triage — fixture-build / retire / accept-gap for each of 6 skipped blocks | P2 | medium | clarity on the chaos-test gap matters before the next prod-readiness review |
| 6 | hub#125 | `[distributed-core / docs]` Older audit-doc closure sweep — mark shipped / archive superseded / file live follow-ups | P3 | medium | a future reader can scan one index instead of nine drift-prone docs |
| 7 | hub#126 | `[distributed-core / deps]` Dependency upgrade pass — eslint v9 flat config + typescript-eslint v8 + @types/node v22 + engines field | P3 | medium | tooling staleness is approaching the point where it blocks a contributor |

Future considerations (NOT filed as tasks — bundled here for
context):

- **MetricsRegistry default-labels (DC-2.1)** — small enhancement
  surfaced by the gateway integration spec; could fold into Task 3 or
  Task 4 if the operator wants it explicit. Kept out of the seven so
  the list stays focused on backlog hygiene.
- **Bench-harness drift** — `benchmarks/run-all.ts` exists but no
  recent benchmark run is published. Would be its own task if a
  performance regression appears.
- **Examples test coverage** — `examples/*/run.ts` are not currently
  run by `npm test`. Bringing them under CI / Jest is a separate
  task if examples-as-tests becomes a goal.

---

## §5. Acceptance check

- [x] Audit report at `docs/audits/2026-05-01-improvement-audit.md`.
- [x] 7 hub tasks created (between 5 and 10) with `owner_agent="distributed-core"` and plain-language framing.
- [x] Handoff to orchestrator summarizing the top findings + listing the task IDs.
- [x] Stayed inside `~/Projects/distributed-core` (no cross-repo edits).
- [x] No fixes attempted in this task — every finding became a follow-up task.
