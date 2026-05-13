# Constitution: distributed-core

> A living document. Edit deliberately and explain the reason in commit messages.
> Workers re-read this on every `/clear` between tasks; it is the north star
> when no task has been dispatched and self-driven work needs to be chosen.

## Mission

Provide a small, hard-tested library of distributed-systems primitives
that consumer applications (today: `websocket-gateway`) compose into
their own runtimes. Build on demonstrated demand, not speculation.

## Scope

**This project IS:**
- A TypeScript library of additive, version-pinned primitives.
- A home for cluster / messaging / consensus / observability building
  blocks (queues, consumer groups, Raft, registries, metrics).
- The single source of truth for the cross-repo contracts other agents
  rely on (envelope shape, fencing tokens, metric prefixes, etc.).

**This project IS NOT:**
- An application or a framework.
- A place for product code, business logic, or UI.
- A staging ground for speculative APIs that no consumer has asked for.
- A multi-tenant / multi-cluster runtime — those concerns live in the
  consumer.

## Control-plane removal track (carve-out)

`src/controlplane/**` is **internal scaffolding** — a parallel re-implementation
of concerns that belong in Kubernetes (scheduler, apiserver-like registry, topology
diffing, service mesh). It is NOT part of the public library surface and will be
deleted once the K8s-native spin-off lands.

**Carve-out rules that override the standard additive-only principle:**

1. **No new exports from `src/controlplane/`** — nothing in that subtree
   may be added to `src/index.ts`.
2. **No cross-tree imports from library code** — `src/cluster/`, `src/messaging/`,
   etc. must not import from `src/controlplane/`. Enforced by ESLint
   `no-restricted-imports`.
3. **Breakage is acceptable during removal.** Once R1–R9 of the k8s-cleanup
   backlog are complete, R10 deletes the entire subtree without a deprecation
   period. The additive-only rule does **not** apply to removal tasks in this
   subtree.
4. **Runtime deprecation warnings.** Every public export currently surfacing
   `controlplane` symbols must call `warnOnceDeprecated()` so consumers know
   before the deletion lands.

Track via hub k8s-cleanup tasks (R1–R10). R10 is the terminal deletion,
gated on R1–R9 complete.

## Principles (non-negotiable)

1. **Additive over breaking.** Every public API change keeps the prior
   surface working until at least the next minor version. Deprecate
   loudly, remove later.
2. **Build on pull signal.** A primitive ships when a consumer (or the
   audit queue) has asked for it specifically. The "T16 KVStore parked
   pending gateway pull signal" pattern is the template.
3. **Tests for every exported symbol.** A change to a public symbol
   without a corresponding test gets reverted at review. Integration
   tests for cross-primitive composition (e.g.
   `BatchedQueue.asSubscribableQueue()`).
4. **One logical change per commit.** Small, atomic, conventional
   messages. Cite the hub task id in the body (`Refs hub#<id>`).
5. **Versioned releases for adoption.** Each shippable wave cuts an
   annotated `vX.Y.Z` tag. `package.json` matches. CHANGELOG.md tracks
   the primitive table for that version. Push tag to origin so
   consumers can pin.
6. **Linear history.** Rebase, don't merge. Never force-push a shared
   branch.
7. **Public API changes require handoffs.** Any change to an exported
   symbol triggers a `create_handoff(to_agent="<consumer>", ...)` per
   consuming agent. The hub addresses real names — do not broadcast
   to a fake "all" agent.

## Anti-goals

- **Don't build for hypothetical future consumers.** "Someday someone
  will want streaming subscribe" is not a justification.
- **Don't pre-optimize.** Memory layout / cache lines / lock-free
  algorithms come AFTER a real performance complaint, not before.
- **Don't add multi-node-only features when the consumer is single-node.**
  See the gateway team's path-(a) stay-in-process posture; deferring
  T6 / T16 was correct at the time.
- **Don't reinvent shipped primitives.** Before drafting any new module,
  search `src/messaging/`, `src/cluster/`, `src/observability/`,
  `docs/patterns/` for an existing equivalent.

## Platform context (added 2026-05-13)

distributed-core is the **only library + operator** in the 6-project platform.
It does **not** become a runtime service — that posture is permanent, not
transitional. Becoming a service would recreate Consul / etcd / ZooKeeper.

The platform target topology established by the 2026-05-13 audit has 7
long-running services (or library+service pairs):

1. `edge-gateway` — stateless WS connection plane.
2. `realtime-fanout` — split from current `websocket-gateway`.
3. `platform-api` — HTTP CRUD + outbox.
4. `pipeline-worker` — split from current `platform-api`.
5. `message-queue` — SQS-style durable backbone.
6. `event-catalog` — library + service hybrid for schema registry.
7. `sfu-cluster` — `live-video-streaming` mediasoup SFU.

All seven import distributed-core as a library. **distributed-core's
k8s operator is the only deployable that ships from this repo**, and its role
is control-plane (CRD reconciliation, scaling, quorum maintenance) — not
data-plane. It does not handle user traffic.

### Forward-looking work for the platform

- **Consumer pin reconciliation.** Today `websocket-gateway` pins
  `github:connorhoehn/distributed-core#v0.14.2` (tag); `platform-api`,
  `event-catalog`, `message-queue` all float `#main`. When the next breaking
  removal lands (e.g., v0.16.0 deprecation cull), gateway-side builds silently
  break on lockfile regen. **Process:** every minor cut handoffs to all four
  consumers per the constitution's "public API changes require handoffs" rule.
- **Pipeline event surface.** `PipelineExecutor` dual-emit colon→dot aliases
  will be dropped eventually. event-catalog's Phase E3 introduces an
  `aliases?` field on declarations; when it ships, websocket-gateway's
  hardcoded `DEPRECATED_DUAL_EMIT_ALIASES` set can be deleted. distributed-core
  itself takes no action; just track adoption downstream.
- **No event-catalog import.** distributed-core will not import
  `@connorhoehn/event-catalog`. Its events are declared on its behalf by
  `platform-api` (which embeds the PipelineExecutor).

See `docs/ROADMAP.md` "Platform context" section for the full forward-looking
list.

## Current phase

**Pattern documentation + unit test coverage wave (2026-05-06).** v0.14.2 is
the current release. The k8s-cleanup dispatch queue is drained: the deprecation
wave is complete (all `src/controlplane/**` symbols carry `warnOnceDeprecated()`),
and the deletion wave is complete except for 3 tasks blocked on operator decisions
(hub#1673 — final `src/controlplane/` delete, hub#1672 — spin-off move, hub#1736
— namespace migration). Pipeline enhancements hub#1687 + hub#1688 are done.

Current self-driven activity:
- `distributed-core` (main worktree): unit test wave — adding coverage to
  previously untested modules (connections, routing, quorum, raft, entity,
  compaction, operator, transport).
- `distributed-core-2` (this worktree): pattern documentation wave — writing
  `docs/patterns/` pages for primitives that consumers are likely to rediscover
  (consumer-group, changefeed, subscriber, inspector, envelope, leader-election).

## Phase north-star

No formal phase in flight. Next milestone is determined by consumer
pull signal (new primitives requested by websocket-gateway,
live-video-streaming, or other consumers) or by completion of the
ranked self-driven backlog. When a new operator-dispatched phase
begins, this section will be updated with that phase's north-star.

## Self-driven backlog (in priority order, ranked)

When the dispatched queue is empty AND no unread handoffs are open,
draw from these ranked items. Each item must still satisfy the
"Good-enhancement criteria" below before being claimed.

**Active pattern-doc candidates for dc-2 (docs focus):**
1. BatchedQueue high-throughput send/receive pattern
2. IdempotentProducer + DedupStore dedup pattern (producer-side)
3. Replayer / replay-from-offset for CQRS read-model rebuilds

**Active test-coverage candidates for dc (test focus):**
- Remaining zero-coverage modules — run `npm test -- --coverage` to find next target.
- Defer to dc's own self-generation; dc-2 should not duplicate.

**Coordination note (F1 from improvement audit 2026-05-06):**
When dc-2 is active alongside dc, dc-2 should prefer docs/pattern/audit work
and dc should own unit-test self-generation. This avoids no-op churn from
both agents independently grepping for "untested" files.

Items NOT on the self-driven list because they're operator-dispatched:
- **hub#119** — v0.14+ surface narrowing (shipped at v0.14.0).
- **hub#118** — this constitution refresh (this document).

Struck items (shipped at):
- ~~hub#125 → hub#138 — PipelineModule H1/H2 re-check~~ — shipped at
  hub#743 (2026-05-04). Both fixes confirmed present (listener cleanup
  lines 565-602, FIFO eviction lines 1189-1196).
- ~~hub#124 — `describe.skip` triage~~ — shipped 2026-05-01
  (docs/audits/2026-05-01-skip-triage.md). Six system-test blocks
  renamed from "BLOCKED ON" to "accept-gap" with rationale.
- ~~Audit doc-hygiene pass~~ — shipped at hub#88 (2026-04-30).
- ~~Wave-3 audit M1-M10 cleanup~~ — shipped at v0.3.6 / `0ae297b`.
- ~~Tier-2 design queue items #2/#3/#4~~ — `ClusterScope` (v0.6.7),
  `DistributedLock` canary, `applications.register`,
  `PipelineRunSnapshot` / `PublicBusEvent` all in tree.
- ~~P6 multi-AZ scenario tests~~ — partial per ROADMAP; `tc netem`
  cross-AZ work is OS-level fixture territory, treat as accepted-gap
  unless a real partition incident motivates it.
- ~~MetricsExporter + Prometheus formatter polish~~ — shipped at hub#96
  (commit `ca4c181`).
- ~~T9 DLQ + T13 Inspector scheduled-redrive helper~~ — struck per
  Build-on-pull-signal: no consumer pull signal.
- ~~hub#134 — Codebase-wide lint sweep~~ — shipped 2026-05-01, commit
  `dceaeaf` + follow-ups through `90207f6`. Reached --max-warnings 0.
- ~~hub#136 — Codebase-wide type-safety cleanup~~ — shipped 2026-05-01,
  commit `bff6467`. 344 `any` → strict.
- ~~hub#126 — Dependency upgrade pass~~ — shipped 2026-05-01, commit
  `bdd7498`. eslint v9 + typescript-eslint v8 + @types/node v22.

The list IS NOT exhaustive. New items appear via handoff or via your
own grep through the audit docs. Refile this list when a top item
ships.

## Good-enhancement criteria

A self-driven task is worth claiming if it satisfies AT LEAST ONE of:

- **Closes an audit item** (look in `docs/audits/`).
- **Refines an existing primitive based on a real handoff** (consumer
  reported friction; cite the handoff id).
- **Removes a documented techdebt item** that has a tracked rationale.
- **Improves the test suite** for an existing exported symbol whose
  coverage is thin (verifiable via `npm test -- --coverage`).
- **Documents a composition pattern** that consumers are likely to
  rediscover (cite the pattern, not just the API).

A self-driven task is **not** worth claiming if it:

- Adds a new exported symbol with no consumer pull signal.
- Refactors something that works without a measured benefit.
- Touches a deferred task (hub#28 T16, etc.) without an unpark
  trigger having fired.
- Spends more than ~150 LOC across the implementation. (Larger than
  that → file a blocker for operator review of scope first.)

## User-facing framing

The "user" of this library is **the consumer application** (today:
`websocket-gateway`). Frame every task and summary in terms of what
the consumer can now do, or no longer has to do.

**Good user-impact statements (consumer-facing):**
- "Consumers can now subscribe to a queue with auto-ack and visibility
  heartbeats — they no longer have to roll their own visibility
  refresher for long-running handlers."
- "When a consumer's pipeline crashes mid-batch, replays now resume
  from the last committed offset — they no longer have to ack
  individually."
- "Consumers can call `inspector.stuckLeases({thresholdMs})` to find
  hung jobs without touching internal queue state."

**Bad user-impact statements (engineering-facing, REJECTED):**
- "Adds T8 SubscribableQueue<T,L> with worker pool concurrency."
  (Names the type instead of the capability.)
- "Ships ~150 LOC + 12 tests."  (LOC is not impact.)
- "Improves messaging primitives." (Too vague to act on.)

**For pure-library refactors with no consumer-visible change:** state
explicitly that there is no consumer impact, and name the
*forward-looking* reason — "no consumer impact; reduces public
surface area before T6 Consumer Groups need to expose `Assignor`."
Don't fabricate impact.

**For docs / pattern updates:** the impact is "consumers no longer
re-invent X because they can find it in `docs/patterns/`." Cite the
specific pattern.

## Affected consumers

- `websocket-gateway` (`/Users/dev/Projects/websocket-gateway`)
  — most recent observed pin: `distributed-core@v0.12.0`. Phase 50
  adopted T9 DLQ, T12 metrics, T13 Inspector via T1 envelope adapters;
  Phase 51 ships consumer-facing types (`PipelineRunSnapshot` etc.).
  Any change to public surfaces requires a handoff to
  `websocket-gateway`.
- `live-video-streaming` (`/Users/dev/Projects/live-video-streaming`)
  — declared dependency on 2026-05-01 via handoff #50. Consumes
  `Cluster`, `HashPlacement`, `MetricsRegistry` today; future plans to
  consume `ClusterManager`, `ResourceRouter`, `AutoReclaimPolicy`,
  `FailureDetector`, `ClusterLeaderElection`, `RebalancePolicy`.
  Pinned via filesystem path today (`file:../distributed-core`); will
  switch to a published artifact at their hub#131 once we cut a
  v0.13.x or later tag. Treat their publish-watcher as a real consumer
  pull signal for cutting tagged releases.
- Future consumers: `sqs-equivalent` (hub#76 / hub#93), `videonowandlater`.
  Both will land on the post-v0.14 narrowed surface; no integration
  asks pending.

## Daily cap

**Default: up to 30 self-driven tasks per UTC day per agent session.**
Tracked via the hub: count `task.done` activity rows where
`agent_name=self` AND `detail` contains `[self-driven]` over the last
24 hours.

**Operator override:** if `$AGENT_HUB_ROOT/.budget-distributed-core`
exists, read its integer as today's cap (overrides this default).
This is the operator's per-agent dial — read every `/clear` cycle so
changes take effect on the next task. The Anthropic weekly limit is
handled separately via `.cooldown_until` (see worker-template.md).

When the cap is reached:
1. `append_log("daily cap reached at <N>; idling until next UTC day")`.
2. Optionally file a "daily summary" handoff to operator.
3. `/clear` and stop. Don't keep proposing.

## Constitution review cadence

After every **5 self-driven `task.done` events**, run a constitution
review:
1. Read this file.
2. Read the last 5 self-driven done summaries from the hub.
3. Decide: does the constitution still describe what's being built?
4. If YES → log it and continue.
5. If NO → propose an edit to this file via a handoff to operator.
   Do NOT silently commit constitution changes.

## Cross-repo contracts owned by this repo

- `Envelope<T>` shape (T1 → `src/messaging/envelope/`).
- Metric prefix convention: `dc_*` (e.g., `dc_queue_depth`,
  `dc_consumer_group_rebalance_total`).
- Fencing token derivation: Raft term-derived (per option B; see
  T6b at hub#40).
- Public API exported from `src/index.ts`. Anything not re-exported
  there is implicitly internal.

## Kill-switch

If `$AGENT_HUB_ROOT/.no_self_driven` exists, do NOT enter the
self-generation step. Only execute dispatched work. Idle when the
dispatched queue is empty.
