# T6 Consumer Groups — post-ship architecture review

**Date:** 2026-04-30
**Wave:** lib-expansion-3 T6a–T6d (hub#39 → hub#42)
**Released as:** v0.12.0 (`38be10e`)
**Reviewer:** distributed-core agent (closes hub#67)
**Method:** read-only audit of `src/messaging/queue/{Assignor,ConsumerGroupStateMachine,ConsumerGroup,OffsetStore,QueueMetrics}.ts`, the T6 unit + integration tests, and `docs/patterns/job-queue.md` §"Optional: T6 ConsumerGroup."

The deliverable answers the question: *"if a real consumer pulls T6
ConsumerGroup tomorrow, what bites them first?"*

## Severity scale

- **Critical** — silent data loss / corruption / safety violation.
- **High** — correctness gap under specific conditions a real consumer will hit.
- **Medium** — operability / docs / ergonomics gap that surfaces in adoption.
- **Low** — style / polish / minor footgun.

## Summary

| Severity | Count | Findings |
|---|---|---|
| Critical | 0 | — |
| High | 3 | F1 OffsetStore fencing not enforced; F2 committed-offset gauge stale between joins; F3 lag gauge never auto-populated |
| Medium | 6 | F4 dead `subscriptions` field; F5 no rebalance debouncing; F6 empty groups never pruned; F7 no Raft-backed ConsumerGroup template; F8 join-result staleness race; F9 no standalone hello-world example |
| Low | 6 | F10 InMemory generation resets on restart; F11 already-member rejoin doesn't bump pendingRebalance; F12 no-change rebalance still fires; F13 ApplyResult union is heavy public surface; F14 ConsumerGroupStateMachine top-level export; F15 unbranded MemberId / AssignmentPartitionId |

No Critical findings — the fencing-token derivation is sound, the state
machine is deterministic, and replicas converge byte-stably.

## Dimension-by-dimension walkthrough

### Dimension 1 — Fencing-token correctness

The task's "Generation = Raft term per T6b" framing is **not** what the
code does. The code documents (`ConsumerGroupStateMachine.ts:21-31`):

> Why log index, not Raft term: term doesn't bump per rebalance. Two
> rebalances inside one leader's tenure must yield distinct fencing
> tokens, and Raft's log index is the only field that's strictly
> monotonic across every applied command.

Generation is `entry.index` of the `cg-rebalance` command, set in
`applyRebalance:299`. This is **correct** and survives:
- Member-leave-and-rejoin within one term ✅ (each rebalance gets a
  strictly higher index)
- Replay from snapshot ✅ (log index is stable)
- Replica convergence ✅ (every replica computes the same index)

But the consumer-facing fencing story has a gap.

#### F1. OffsetStore.commit does not enforce fencing tokens. (HIGH)

**Where:** `src/messaging/queue/OffsetStore.ts:77-82` (`OffsetStore.commit`).

**Behaviour:** The commit signature is
`commit(groupId, partitionId, offset, metadata?)`. There is no
`generation` argument. `OffsetStore.ts:24` explicitly notes "library
does NOT enforce monotonicity (commit(N) after commit(N+5) is allowed)."

**Bite:** A stale member that has been evicted but hasn't yet realized
it (latency window between eviction and `'rebalance'` event arriving)
processes one more message and calls `offsetStore.commit(g, p, X)`. By
that time, the new owner has already committed `Y > X`. The stale
write **silently overwrites** the new owner's commit. On the new
owner's next restart, `JoinResult.committedOffsets` returns `X`, and
the consumer reprocesses messages between `X` and `Y`.

**Why this matters even though docs say "use generation to fence stale
workers":** the docs *recommend* fencing but ship no enforcement
helper. Every consumer must build the check themselves
(read-then-CAS-on-generation against an external store, or wrap
`OffsetStore` in a decorator). The path of least resistance — call
`offsetStore.commit` directly — is the unsafe one.

**Suggested fix (follow-up task):** Add `OffsetStore.commit(..., {
generation: number })` overload that rejects writes with `generation <
last-committed-generation` for that (groupId, partitionId). Or ship a
`FencedOffsetStore<O extends OffsetStore>` decorator. Either
~80–120 LOC + tests.

#### F10. InMemoryConsumerGroup `nextIndex` resets to 1 on construction. (LOW)

**Where:** `src/messaging/queue/ConsumerGroup.ts:183-184`.

**Behaviour:** `nextIndex = 1` at construction. If you tear down an
`InMemoryConsumerGroup` and rebuild it on the same persistent
`OffsetStore`, generation tokens decrease (e.g. old token = 50, new
token = 1).

**Bite:** Footgun for tests/dev environments that reuse persistent
storage across coordinator restarts. Production Raft-backed deployments
are unaffected (log index persists). Worth a doc warning in the
`InMemoryConsumerGroup` JSDoc: "fencing tokens reset across construction;
not safe to share an OffsetStore across InMemoryConsumerGroup instances
without an external generation prefix."

### Dimension 2 — Rebalance storms

Walkthrough of "5 members heartbeat-timeout simultaneously":

1. All 5 sessions exceed `now - sessionTimeoutMs`.
2. The next `heartbeat()` from the (one) surviving member runs
   `applyHeartbeat` (`ConsumerGroupStateMachine.ts:252-289`) which
   evicts ALL 5 stale members in a single sweep, then sets
   `pendingRebalance = true` once.
3. `rebalanceIfPending` proposes ONE rebalance command. Cost is
   `O(M*P)` for the assignor (`Assignor.ts:97-118`).

**Result:** N=1 rebalance for N=5 simultaneous evictions. ✅ Not a storm.

But:

#### F5. No rebalance debouncing on rapid joins. (MEDIUM)

**Where:** `src/messaging/queue/ConsumerGroup.ts:158-171` (`join`).

**Behaviour:** Each `join()` call applies a `cg-join` (sets
`pendingRebalance=true`), then immediately calls
`rebalanceIfPending()` → `proposeRebalance()` → `applyCommand(cg-rebalance)`.
N successive `join()` calls produce N sequential rebalances.

**Bite:** A node restart where 100 workers re-join in quick succession
fires 100 rebalance Raft commands + 100 emitter events. The N-th
rebalance's assignment will be the only one consumers actually act on;
the previous N-1 are wasted. Costs scale `O(N * M*P)` = `O(N²·P)` for
worst-case N=members.

**Mitigation pattern Kafka uses:** "static membership" + cooperative
rebalance + a coalescing window (`group.initial.rebalance.delay.ms`).
We don't have this.

**Suggested fix (follow-up task):** Optional `rebalanceCoalesceMs?` on
`InMemoryConsumerGroupOptions`. Pending changes set `pendingRebalance`
and a single timer; the timer expiry triggers one `proposeRebalance`.
~80 LOC + tests. Default off (no coalesce) to preserve current
behavior.

#### F12. `applyRebalance` does not compare new vs old assignment. (LOW)

**Where:** `ConsumerGroupStateMachine.ts:291-308`.

**Behaviour:** Every `cg-rebalance` increments `generation` (= log
index) and emits a rebalance event, even if the resulting assignment
is byte-identical to the previous one (e.g.
`setPartitions(samePartitionsInDifferentOrder)` triggers — wait, that
case is handled by `setPartitions` early-return at
`ConsumerGroup.ts:283-289`. But `setPartitions(p)` where p strictly
differs in *value* but the *resulting assignment* doesn't change can
still fire a no-op-effective rebalance).

**Bite:** Tiny — a wasted Raft round-trip per pathological case. Not a
correctness bug.

### Dimension 3 — State machine determinism

The state machine is deterministic by construction:

- `applyHeartbeat` sorts eviction candidates by memberId before
  iterating (`ConsumerGroupStateMachine.ts:268-269`). ✅
- `nowMs` and `sessionTimeoutMs` come from the command, never wall
  clock. ✅
- `applyJoin` uses `entry.index` for `joinedAtIndex`, not a counter.
  ✅
- `applyRebalance` uses pre-computed `assignmentEntries` from the
  leader. The assignor `RangeAssignor` / `RoundRobinAssignor` both
  sort inputs internally (`Assignor.ts:104-105, 142-143`). ✅
- `exportUserState` sorts groups by id; `snapshotOf` sorts members and
  assignment by memberId (`ConsumerGroupStateMachine.ts:312-320, 399-410`). ✅

Tests that catch a regression: every existing
`test/unit/messaging/queue/ConsumerGroupStateMachine.unit.test.ts` and
`test/unit/messaging/queue/ConsumerGroup.unit.test.ts` would fail if
determinism breaks (the apply-result and snapshot equality assertions
are byte-stable). The integration test
`test/integration/messaging/consumer-group/composition.integration.test.ts`
also exercises a full lifecycle that would diverge under
non-determinism.

#### F11. `applyJoin` already-member branch refreshes subscriptions but does not set `pendingRebalance`. (LOW)

**Where:** `ConsumerGroupStateMachine.ts:200-211`.

**Behaviour:** When a member rejoins (without leaving), subscriptions
are overwritten and `lastHeartbeatMs` is refreshed, but
`pendingRebalance` stays `false`. No new assignment is proposed.

**Bite:** Subtle — only matters if a future assignor uses
subscriptions (the shipped `RangeAssignor` and `RoundRobinAssignor`
ignore them). When `StickyAssignor` ships, this becomes a real
correctness hole — subscription change does not trigger reassignment.

#### F4. `subscriptions` are stored on members but ignored by shipped assignors. (MEDIUM)

**Where:** `Assignor.ts:66-69` — the assignor signature takes
`(members, partitions)`, not subscriptions. `MutableMemberRecord`
stores `subscriptions: ReadonlyArray<string>` but no shipped consumer
of the field reads it.

**Bite:** Dead public-API field. Consumers see
`MemberJoinSpec.subscriptions` and infer they can scope membership by
topic/partition-set, but the assignor ignores their input.

**Suggested fix (follow-up task):** Either (a) propagate
`subscriptions` to a richer assignor signature
`assign(members, partitions, subscriptions)` and document that current
shipped assignors ignore it (forward-compat for sticky/Kafka-shaped
assignors); or (b) remove the field until a real consumer asks for
subscription-scoped assignment. Option (a) preserves the field
additively. Either way, document the semantic explicitly. ~30–60 LOC.

### Dimension 4 — Memory / state-size growth

Per-group state size:
- `members` map — O(active members). Departed members are deleted on
  `cg-leave` (`ConsumerGroupStateMachine.ts:240`) and during eviction
  (`:274-276`).
- `assignment` map — O(active members).
- `lastHeartbeatMs` — single value per member, no history retained.

So per-group memory IS bounded by active membership.

#### F6. Empty groups are never pruned; no `dropGroup(groupId)` API. (MEDIUM)

**Where:** `ConsumerGroupStateMachine.ts:381-397` (`getOrCreateGroup`)
+ no `dropGroup` exists.

**Behaviour:** A group is created lazily on first command and lives
forever. After all members leave, the group record stays in
`groups: Map<string, MutableGroupRecord>` with empty `members` and
`assignment` maps.

**Bite:** A test environment or product flow that uses ephemeral
group ids (`groupId = run-${runId}` style) accumulates one
`MutableGroupRecord` per run, plus the corresponding entry in every
Raft log/snapshot. At 1000 ephemeral groups, memory + snapshot size
grows by ~1000 records (~few hundred bytes each).

**Suggested fix (follow-up task):**
- Add `cg-drop-group` command + `applyDropGroup`.
- Expose `ConsumerGroup.drop()` (single-group async wrapper).
- Optional auto-prune of empty groups older than a configurable
  `idleTtlMs` — emit a `cg-drop-group` from a sweep tick when
  `members.size === 0 && lastRebalanceAtMs < now - idleTtlMs`.

~120–150 LOC + tests. Right at the constitution's per-task LOC cap.

### Dimension 5 — InMemoryConsumerGroup vs Raft-backed

What `InMemoryConsumerGroup` gives you:
- Synthetic log indices (`nextIndex = 1` at construction, monotonic
  *within* one process lifetime).
- Single-process / single-thread sync semantics.
- Same `ConsumerGroup` interface as a Raft-backed impl would expose
  — `join` / `leave` / `heartbeat` / `current` / `getAssignment` /
  `on('rebalance')`.

What you lose vs Raft-backed:
- Replication / consensus across processes.
- Crash recovery for the coordinator (no log persistence).
- Generation tokens that survive coordinator restart (F10).
- Replicated rebalance — if your offset/processing state is shared
  across nodes, an `InMemoryConsumerGroup` per-node will reach
  inconsistent rebalance decisions (each node thinks it's the only one).

**Swap-in contract:** to migrate from `InMemoryConsumerGroup` to a
Raft-backed impl, the consumer:
1. Implements the `ConsumerGroup` interface
   (`src/messaging/queue/ConsumerGroup.ts:109-125`).
2. Submits the four `ConsumerGroupCommand` shapes through their
   `RaftNode` instead of computing log indices locally.
3. Reuses `ConsumerGroupStateMachine` as the apply target on each
   replica.
4. Forwards apply-results to a local `EventEmitter` so listeners on
   `'rebalance'` continue to fire.

This is documented in `docs/patterns/job-queue.md` §"Optional: T6
ConsumerGroup" but only in prose. There is no template / example.

#### F7. No example or template for a Raft-backed ConsumerGroup. (MEDIUM)

**Where:** `examples/` has no `consumer-group/` entry. Docs hand-wave
"swap `InMemoryConsumerGroup` for your own `ConsumerGroup` impl over a
real `RaftNode`."

**Bite:** First multi-node consumer reinvents the wrapper. The
~80–150 LOC of "submit command via raft.propose, await apply, emit
event" is mechanical but error-prone (correct ordering of propose →
wait-for-apply → emit; failure handling for not-leader rejections;
hooking up the state machine on every replica).

**Suggested fix (follow-up task):** ship a
`RaftConsumerGroup<TLogEntry>` reference impl in
`src/messaging/queue/RaftConsumerGroup.ts` that wraps an existing
`RaftNode` provided by the consumer. ~120–150 LOC.
Right at the LOC cap — file as P2, not as a self-driven task.

### Dimension 6 — T7 + T12 wiring assumptions

T6d (this release) wired T7 OffsetStore + T12 ConsumerGroupMetrics into
`InMemoryConsumerGroup`. Three integration assumptions matter:

#### F2. `dc_consumer_group_committed_offset` gauge updates only on JOIN, not on commit. (HIGH)

**Where:** `src/messaging/queue/ConsumerGroup.ts:338-353`
(`fetchCommittedOffsets`).

**Behaviour:** `metrics.setCommittedOffset(p, committed.offset)` fires
exactly when a joining member's offset is fetched and is non-null.
The gauge then stays stuck at that value until the next join for that
partition. **Calls to `offsetStore.commit(...)` from any worker do NOT
update the gauge.**

**Bite:** Dashboards built on this metric show stale values between
member joins. The metric is named `committed_offset` and its help
text says "Last-committed offset for the partition in the group" —
both promise live tracking. The wiring delivers join-time-snapshot
only.

This is the single most likely cause of "the dashboard says we're at
offset 100 but we're actually at 5000" pages. Operators won't suspect
the metric is snapshot-only because nothing in its name suggests it.

**Suggested fix (follow-up task):** Two options (operator picks):
- (a) Wire `OffsetStore.commit` to call `metrics.setCommittedOffset`
  via a `MeteredOffsetStore<O>` decorator. Then any commit that goes
  through the decorator updates the gauge live. ~40 LOC.
- (b) Remove auto-emission from T6d (delete the `setCommittedOffset`
  call in `fetchCommittedOffsets`) and document that `committed_offset`
  is consumer-emitted only. ~10 LOC + a doc update.

Option (a) is the additive choice and matches what the metric name
promises. Recommend (a).

#### F3. `dc_consumer_group_lag` gauge is never auto-populated. (HIGH)

**Where:** `src/messaging/queue/QueueMetrics.ts:208-211`
(`ConsumerGroupMetrics.setLag`) is part of the public class surface
but is never called from anywhere in `src/`.

**Behaviour:** The metric `dc_consumer_group_lag{groupId,
partitionId}` exposes a `setLag(partitionId, lag)` method, but nothing
in the library calls it. Lag = `endOfLog - committedOffset`, and
neither value lives in `ConsumerGroup` (end-of-log is consumer-side
state). The library cannot compute lag without a hook from the
consumer's queue.

**Bite:** A consumer wires `ConsumerGroupMetrics`, expects
`dc_consumer_group_lag` to populate, and finds it's always zero. They
have to discover (via reading the source) that they must call
`metrics.setLag` themselves on every commit.

**Suggested fix (follow-up task):** Either:
- (a) Document loudly in the QueueMetrics module-doc and in the
  job-queue.md pattern that `setLag` is consumer-emitted and provide
  the hook recipe (read end-of-log from the queue, subtract
  committed-offset from OffsetStore, call setLag). ~30 LOC of doc.
- (b) Build a `LagComputer<Q>` helper that takes a queue with an
  `endOfLog` accessor + an OffsetStore + ConsumerGroupMetrics and
  ticks lag on a configurable cadence. ~80 LOC.

(a) is cheap and clarifies expectations; (b) is the additive
"batteries included" path.

#### F8. JoinResult.committedOffsets can reflect stale assignment in Raft-backed deployments. (MEDIUM)

**Where:** `src/messaging/queue/ConsumerGroup.ts:199-215` (`join`).

**Behaviour:** In `InMemoryConsumerGroup.join`:
1. `applyCommand(cg-join)`
2. `rebalanceIfPending()` → `applyCommand(cg-rebalance)`
3. `getAssignment(memberId)` reads the just-rebalanced state
4. `fetchCommittedOffsets(partitions)` does
   `Promise.all(partitions.map(p => offsetStore.fetch(...)))`

For the in-memory impl this is sync end-to-end and can't race. **For a
Raft-backed impl, between (2) and (3)/(4) another rebalance can
land** (e.g., another member joining concurrently). The partitions
returned in `JoinResult` may not match the member's current
assignment by the time the caller reads it.

**Bite:** The caller seeks their consumer cursor to
`JoinResult.committedOffsets` and starts reading partitions they no
longer own. The next `'rebalance'` event will arrive shortly with the
correct assignment, but in the gap, the consumer reads from foreign
partitions.

**Suggested fix (follow-up task):** Document the race in the
`JoinResult` doc comment — "in Raft-backed deployments, this
assignment is a snapshot at join-apply time; a subsequent rebalance
may land before the consumer acts on it. Always trust
`'rebalance'` events as the authoritative assignment source." ~10
LOC of doc. Or more substantively, return the rebalance generation
inside `JoinResult` and have the consumer fence its own partition
reads on it (which would also let F1's fencing-token enforcement
land).

### Dimension 7 — API surface

`src/messaging/queue/index.ts:28-56` re-exports the T6 surface at
package root and at `./messaging`.

#### F13. `ConsumerGroupApplyResult` is heavy public surface. (LOW)

**Where:** `index.ts:41` exports the type;
`ConsumerGroupStateMachine.ts:115-120` defines it as a 5-case
discriminated union.

**Behaviour:** The type is the return type of
`ConsumerGroupStateMachine.apply(...)`. 99% of consumers will use
`InMemoryConsumerGroup` and never see this type — it's only relevant
to consumers building their own Raft-backed `ConsumerGroup`.

**Suggested fix:** Mark `@internal` in the JSDoc to keep it off the
typedoc public surface but keep the export for advanced consumers.
~5 LOC.

#### F14. `ConsumerGroupStateMachine` is exported at top level. (LOW)

Same shape as F13. Top-level export is right for the "I want a
Raft-backed ConsumerGroup" power user, but it sits next to the
`InMemoryConsumerGroup` everyday API in the autocomplete view. A
sub-path export `./messaging/consumer-group/raft` or `@internal`
tagging would tier the surface.

#### F15. `MemberId` and `AssignmentPartitionId` are unbranded type aliases. (LOW)

**Where:** `Assignor.ts:40, 46`. Both are
`type MemberId = string` / `type AssignmentPartitionId = string`.

**Behaviour:** A `MemberId` is structurally indistinguishable from a
`PartitionId` at the type level. `assign(partitions, members)`
(arguments swapped) compiles cleanly.

**Suggested fix:** Brand both:
```ts
type MemberId = string & { readonly __brand: 'cg.member' };
type AssignmentPartitionId = string & { readonly __brand: 'cg.partition' };
```
Plus `MemberId.of(s: string): MemberId` constructor. Breaking change
because consumers passing raw strings would need a cast. Worth it
when the next assignor (StickyAssignor) lands; not urgent now.

#### F9 (covered in Dimension 8 below).

### Dimension 8 — The "no consumer yet" gap

T6 has shipped without a real consumer adopting it. Gateway is
single-node and parked T6 adoption (handoff #29 / hub#34). What's the
smallest example we can hand the first real consumer?

#### F9. No standalone hello-world example for ConsumerGroup. (MEDIUM)

**Where:** `examples/` has no `consumer-group/` directory.

**Closest existing material:**
- `docs/patterns/job-queue.md` §"Optional: T6 ConsumerGroup" —
  comprehensive but embedded in an 800-line pattern doc.
- `test/integration/messaging/consumer-group/composition.integration.test.ts`
  — runnable but framed as a test, not a tutorial.

**Bite:** First consumer who pulls T6 has to read 800 lines of
pattern doc OR a test file with assertion noise to find the wire-up.
The barrier-to-first-line-of-code is too high for a primitive that
should be five lines of setup.

**Suggested fix (follow-up task):** Add `examples/consumer-group/` with:
- `package.json`, `README.md`, `src/index.ts` (~50 LOC).
- A 3-worker scenario: each worker joins, processes 10 fake messages
  per assigned partition, commits offsets, leaves on Ctrl-C.
- README walks through what to look at: `JoinResult.partitions`,
  `'rebalance'` event, `OffsetStore.commit`, `current().generation`.
- ~150 LOC total. Right at the LOC cap — P3 self-driven.

## Recommended follow-up task slate

Filed at end of this review (subject to operator approval; raise
blocker if any are over-scoped):

| Severity | Title | Est. LOC |
|---|---|---|
| HIGH | F1: ship `FencedOffsetStore` decorator (or `commit({generation})` overload) | 80–120 |
| HIGH | F2: live-tracking `committed_offset` gauge via `MeteredOffsetStore` decorator | 40–80 |
| HIGH | F3: document or auto-populate `dc_consumer_group_lag` (LagComputer helper or doc-only) | 30–80 |
| MEDIUM | F4 + F11: subscriptions either propagate to assignor signature or get removed | 30–60 |
| MEDIUM | F5: optional `rebalanceCoalesceMs` debouncing | ~80 |
| MEDIUM | F6: `dropGroup` + optional auto-prune | 120–150 |
| MEDIUM | F7: `RaftConsumerGroup` reference impl over a `RaftNode` | 120–150 |
| MEDIUM | F8: doc the JoinResult-vs-rebalance race | ~10 doc-only |
| MEDIUM | F9: `examples/consumer-group/` hello-world | ~150 |
| LOW | F10, F12, F13, F14, F15 | consolidated polish task (F8 doc + F10 + F13 + F14 closed in cleanup commit; F12, F15 still open) |

The three HIGH findings (F1, F2, F3) all touch the consumer→library
contract for offset commits + observability. They tend to be
co-discovered by the first real adopter — an operator who tries to
wire dashboards finds F2/F3, and an SRE doing an incident-walkthrough
finds F1. Filing them as a coherent v0.13 hardening wave is the
operator's call.

## Closing note

T6 is genuinely well-scoped for what it shipped. The findings here
are all "next-mile" items — none of them block adoption, and the
worst case (F1: stale member overwrites offset commit) only fires
under genuinely concurrent workloads that the path-(a) gateway
posture rules out for the foreseeable horizon. But when a real
consumer arrives, F1 + F2 are the first two questions they'll ask.
Better to have answers ready than to discover them in an incident.
