# E2E integration-loop runner — design

Status: **DESIGN** (2026-05-30). Implementation split across
hub follow-ups filed by hub#1077 (see "Follow-up tasks" at bottom).

## Problem

Operators want the `live-video-streaming` + `websocket-gateway` agent
pools to grind on the call / hangout / screen-share / recording
integration nonstop until green, using Playwright (in
`../realtime-examples/e2e/{calls,hangout,recordings}/`) as the
validation surface. Without a runner, agents finish dispatched tasks
and idle — the loop should *generate* the next task automatically from
real failure signal.

## Design principles

1. **One mapping, one source of truth.** The failure-class taxonomy
   below lives in this doc. Runner code reads from it; it does not
   embed its own copy. When operator triages a new bug class, the doc
   is the only place to add it.
2. **Idempotent.** Same failure-class hits N times → one open hub
   task with N timestamped comments, not N tasks.
3. **Respects operator authority.** If operator marks a hub task
   `done`, runner does NOT reopen it — it files a new "regression"
   task and links to the closed one.
4. **3-strike escalation.** Same bug class fails 3 consecutive runs
   without resolution → runner raises a blocker (not another
   comment), so the bug class stops being noise.
5. **Cross-repo via handoffs only.** Runner never edits
   `../realtime-examples/`. If a trace implicates gateway code,
   runner files a hub task owned by `websocket-gateway`.

## Architecture

Three composable units (one follow-up hub task per unit):

```
[ runner shell ]  →  [ failure parser + hub matcher ]  →  [ 3-strike escalator ]
   spins Tilt,         reads JSON, taxonomy-matches,         counts consecutive,
   runs Playwright,    appends to / creates hub task         raises blocker @ 3
   exports JSON
```

Each unit is independently testable. The runner shell calls the parser
as a subprocess and the parser calls the escalator as a subprocess
(or a library function — implementer's call). Compose via a top-level
`scripts/run-integration-loop.sh` driven by `/loop` or cron.

### A. Runner shell (`scripts/run-integration-loop.sh`)

- Idempotently brings up local Tilt cluster (`hack/dev-up.sh` or
  equivalent — check for existing pod, skip bring-up if green).
- Runs `cd ../realtime-examples/e2e && npm test -- --reporter=json
  --output e2e-results.json calls hangout recordings`.
- Captures: result JSON, stdout/stderr, trace zips, screenshots.
- Emits a stable artifact layout under `/tmp/lvs-loop-<UTC-ISO>/`.
- Heartbeats the hub between runs.
- On green: sleeps `LOOP_INTERVAL_SEC` (default 600s), loops.
- On red: hands control to the parser (next unit), then loops.

### B. Failure parser + hub matcher

- Input: Playwright JSON results, taxonomy table from this doc.
- For each failed spec, match against bug-class regexes; pick the
  one with highest specificity (longest regex / most specific
  pattern wins).
- For matched class: query hub for tasks where
  `title contains <bug-class title-stub>` AND `status IN (open,
  claimed, blocked)`. If found, `append_log` (or a "comment" via
  handoff if task is owned by another agent) with timestamp + spec
  name + trace path + screenshot path + the failing assertion. If
  not found (or only `done` results exist), `create_task` titled
  `<spec name> — <failure summary>` owned by the agent the taxonomy
  table names for that class; reference the closed task as
  "regression of hub#<closed-id>".
- For unmatched: `create_task` titled `<spec name> — uncategorized
  e2e failure` owned by `live-video-streaming` (since the runner
  lives here); operator triages.

### C. 3-strike escalator

- State: a small JSON file at `/tmp/lvs-loop-strikes.json` keyed by
  bug-class slug. Each entry: `{ count: int, first_seen: ISO,
  last_seen: ISO, task_id: int }`.
- On every matched failure, increment count. On any **green run for
  the same spec name**, reset count to 0.
- When count reaches 3, `raise_blocker(task_id=<matched task>,
  reason=<3-strike framing>)`. Blocker reason follows the
  worker-template plain-language shape: situation + recommended
  option + A/B/C cost-risk-value lattice. Do not re-raise while a
  blocker is already open against that task — query first.

## Failure-class taxonomy

| Slug | Spec-name pattern | Error-message hints | Owner agent | Stub for hub-task title |
|---|---|---|---|---|
| `black-screen` | `two-tab-camera-bidir`, `*camera*black*`, `*remote-video*` | `pixel variance .* below`, `<video>.*black`, `decoder.*no.*frame`, `consumer.*not.*receiving` | `live-video-streaming` | "Black-screen on remote WHEP consume" |
| `screen-share-fanout` | `screen-share*`, `*display-media*fan*out*` | `:screen.*not.*found`, `addProducer.*screen`, `screen.*tile.*missing` | `live-video-streaming` | "Screen-share track fan-out across tabs" |
| `recording-playback` | `recordings/*`, `*record-then-play*`, `*hls-playback*` | `manifest.*404`, `segment.*404`, `playback.*stall`, `decode.*error.*recording` | `live-video-streaming` | "Intermittent recording-playback failures" |
| `hangout-join` | `hangout/*join*`, `pre-created-hangout*`, `*ws-join*` | `join.*timeout`, `participantId.*conflict`, `Stage.*not.*joined`, `404.*channel` | `websocket-gateway` | "Hangout pre-create / join reliability" |

Add new rows above this line. Slugs are kebab-case + stable —
they become the strike-counter keys.

### Specificity tiebreak

When >1 row matches a single failure, prefer the row whose
error-message hint matched (over a spec-name-only match). When
tied on that, prefer the row defined earlier in the table.

## Idempotence rules

1. Before `create_task`, search hub tasks for the exact title-stub
   AND status IN (`open`, `claimed`, `blocked`). Skip create if found.
2. Comment (via `append_log` or handoff) is the default action on
   match — never auto-update task description.
3. Same trace path is never appended twice to the same task. Parser
   keeps a per-run set; if it sees the same `(task_id, trace_path)`
   pair, drops the second.

## Regression handling

If the only matches are `done` tasks (no open/claimed/blocked):
- Create a new task titled `<spec> — regression of hub#<closed-id>`.
- In the description, reference the closed task's commit SHA and
  done-summary first line (the "User impact" prefix).
- This is the only path that re-files against a closed bug class.

## Cross-repo coordination

- Tasks owned by `websocket-gateway` are filed via `create_task`
  with `owner_agent="websocket-gateway"` AND a parallel
  `create_handoff` to that agent summarising the failure +
  pointing at the trace path.
- Runner never edits `../realtime-examples/` files. If a fix needs
  both repos, file two tasks (one per agent) and link via the
  handoff message.

## Out of scope (for this design)

- CI / GitHub Actions integration. Loop is local-developer-only
  per the 2026-05-28 decomposition directive.
- Auto-fix attempts. Runner files; it does not patch.
- Cluster bring-up resilience beyond a "skip if green, retry once
  if red" check. Operator handles repeated cluster-bring-up
  failure manually.
- Cost / token throttling beyond the existing daily cap in
  `.agent/CONSTITUTION.md`. Runner respects `.no_self_driven` and
  `.cooldown_until` like any agent.

## Follow-up tasks (filed against hub#1077)

1. **Runner shell** — `scripts/run-integration-loop.sh` (≤80 LOC).
2. **Failure parser + hub matcher** — `scripts/loop-parser/` Node
   module (≤150 LOC including taxonomy loader).
3. **3-strike escalator** — `scripts/loop-parser/escalator.js`
   (≤80 LOC) + a small unit test for the count/reset logic.

Claim in this order — each depends on the previous unit being
present in tree but does NOT depend on its end-to-end correctness
(parser can be exercised against a captured-JSON fixture without
the runner shell actually invoking it; escalator can be unit-tested
against a synthetic JSON state file).
