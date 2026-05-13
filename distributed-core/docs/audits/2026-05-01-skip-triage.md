# describe.skip triage — 2026-05-01

**Closes:** hub#124 (audit follow-up §F4 from
`docs/audits/2026-05-01-improvement-audit.md`).

The 2026-04-23 test-quality audit flagged six `describe.skip` blocks
in the `test/system/` tree carrying "BLOCKED ON: \<fixture\>" tags
with no schedule for unblocking. This doc records the per-block
triage decision.

## Per-block decisions

| # | File | Block | Decision | Rationale |
|---|---|---|---|---|
| 1 | `test/system/transport/transport-layer.test.ts` | congestion handling | **accept-gap** | OS-level back-pressure fixture is operator territory. Logical layer covered by `test/unit/transport/*` + `test/unit/transport/message-batcher-*`. |
| 2 | `test/system/state/state-persistence.test.ts` | crash-restart consistency | **accept-gap** | Process-restart fixture is a separate harness. Logic covered by `test/unit/persistence/wal-*` + `test/unit/persistence/wal-rotation*`. Build only if a real crash-restart consistency bug surfaces. |
| 3 | `test/system/state/state-persistence.test.ts` | state synchronization | **accept-gap (retire candidate)** | Multi-node sync is already covered at integration-test layer (`test/integration/cluster/*`, `test/integration/crdt/*`, `test/integration/messaging/*`, EntityRegistrySyncAdapter unit tests). System-level placeholder duplicates that ground. Operator may pull the trigger to retire. |
| 4 | `test/system/chaos/chaos-testing.test.ts` | network chaos | **accept-gap** | Jepsen-style fault-injection harness is a strategic build decision. Smaller-scope coverage in `test/integration/partition-safety.test.ts` + `ChaosOrchestrator` chaos-partition-heal suite is the accepted level. |
| 5 | `test/system/chaos/chaos-testing.test.ts` | node chaos | **accept-gap** | Same Jepsen rationale as #4. Byzantine-failure subitem is explicitly out of scope per `docs/ARCHITECTURE.md` (no full consensus). Coverage: chaos-kill-restart integration suites. |
| 6 | `test/system/chaos/chaos-testing.test.ts` | system recovery | **accept-gap** | Post-partition state-replay is documented in `docs/ARCHITECTURE.md` "Partition behaviour" — the library does not auto-reconcile. `test/integration/partition-safety.test.ts` pins the verdict. System-level placeholder duplicates. |

## Action shipped this task

Each `describe.skip` title was renamed:
- Before: `'<name> (BLOCKED ON: <fixture>)'`
- After: `'<name> (intentionally skipped — accept-gap[, retire candidate])'`

Surrounding comments were rewritten to point at the existing coverage
the gap rationale leans on (specific test paths, ARCHITECTURE.md
sections) so a future contributor doesn't re-discover the same
question with no context.

No tests were retired (deleted) in this task. Block #3 was tagged as
a "retire candidate" because the integration-test coverage is robust
enough that the system-level placeholder adds no signal — but the
deletion is left for an operator-driven follow-up.

## Strategic decisions deferred

Two operator-territory decisions surface here but were NOT made in
this task:

1. **Build the Jepsen-style harness** — would unblock blocks #4, #5,
   #6. The work is multi-day to multi-week depending on scope. Deferred
   pending a real production incident motivating the spend.
2. **Retire block #3** — file a small `git rm` follow-up if the
   operator wants the system-level placeholder gone. Current state is
   "kept as documentation of the intended surface."

If either decision flips, file a follow-up task and re-open this audit
file with the resolution.

## Acceptance check

- [x] All six `describe.skip` blocks no longer carry a "BLOCKED ON:
      \<fixture\>" tag.
- [x] Each block has a brief rationale comment + a per-block decision
      recorded above.
- [x] `npm test` skipped count unchanged (6 skipped describes still
      skip — same total tests-skipped count of 13 preserved).
- [x] Audit closure file at `docs/audits/2026-05-01-skip-triage.md`.
