# Library Expansion 2 — v0.9.0

Adds **ten library-side primitives** that complete the consumer-driven gap list surfaced after v0.8.0 shipped. Same discipline as v0.8.0: interfaces + in-memory references; consumers bring backends.

The ten items have **no internal dependencies** — each extends an existing v0.7/v0.8 surface and is independent of the other nine. So this rollout is a **single merge wave** instead of v0.8.0's four.

## What this rollout adds

| # | Code | Item | LOC | Tier |
|---|---|---|---|---|
| 1 | U1 | Per-key TTL primitive | ~250 | 1 (multi-system) |
| 2 | U2 | RetryBackoffQueue (extends `HintedHandoffQueue`) | ~250 | 1 |
| 3 | U3 | `raftFanOut` adapter (sibling to `quorumFanOut`) | ~150 | 1 |
| 4 | U4 | Async leader-follower replication primitive | ~600 | 1 |
| 5 | U5 | Conditional write / CAS protocol | ~400 | 2 |
| 6 | U6 | Range scan with paginated cursor (extends `KVStore`) | ~200 | 2 |
| 7 | U7 | Tiered + time-window compaction policies | ~500 | 2 |
| 8 | U8 | Zone-aware consistency levels (`LOCAL_QUORUM`, `EACH_QUORUM`) | ~200 | 2 |
| 9 | U12 | Schema registry (general-purpose, NOT EventBridge-coupled) | ~400 | 3 |
| 10 | U13 | Causal-stable tombstone GC (with PBT suite + day-1 CI) | ~500 | 3 |

**Total: ~3,450 LOC.** ~30% smaller than v0.8.0.

## Documents

| File | Purpose |
|---|---|
| [`00-system-context.md`](./00-system-context.md) | Paper interface contracts for all 10 items — every implementing agent codes against these |
| [`01-rationale.md`](./01-rationale.md) | Why these ten, what they unlock per spin-off |
| [`phases/U1-ttl.md`](./phases/U1-ttl.md) | Per-key TTL primitive |
| [`phases/U2-retry-backoff.md`](./phases/U2-retry-backoff.md) | RetryBackoffQueue extension |
| [`phases/U3-raft-fanout.md`](./phases/U3-raft-fanout.md) | `raftFanOut` adapter |
| [`phases/U4-leader-follower.md`](./phases/U4-leader-follower.md) | Async leader-follower replication |
| [`phases/U5-conditional-write.md`](./phases/U5-conditional-write.md) | CAS protocol |
| [`phases/U6-paginated-cursor.md`](./phases/U6-paginated-cursor.md) | KVStore paginated scan |
| [`phases/U7-compaction-variants.md`](./phases/U7-compaction-variants.md) | Tiered + time-window compaction |
| [`phases/U8-zone-aware-consistency.md`](./phases/U8-zone-aware-consistency.md) | Zone-aware consistency levels |
| [`phases/U12-schema-registry.md`](./phases/U12-schema-registry.md) | Schema registry |
| [`phases/U13-tombstone-gc.md`](./phases/U13-tombstone-gc.md) | Causal-stable tombstone GC + PBT |

## Execution model

Each brief is **self-contained**. Agent runs with brief + `00-system-context.md`. Same isolation/worktree pattern as v0.8.0.

**Concurrency model:** all 10 agents run in parallel worktrees. **Single-wave merge** because no internal deps.

## Phase status

```
[ ] U1  — Per-key TTL primitive
[ ] U2  — RetryBackoffQueue
[ ] U3  — raftFanOut adapter
[ ] U4  — Async leader-follower replication
[ ] U5  — Conditional write / CAS protocol
[ ] U6  — Range scan paginated cursor
[ ] U7  — Tiered + time-window compaction
[ ] U8  — Zone-aware consistency levels
[ ] U12 — Schema registry
[ ] U13 — Causal-stable tombstone GC (+ PBT suite)
```

## Discipline rules carried forward from v0.8.0

1. **Paper contracts in `00-system-context.md` are LAW.** No silent changes. Surface back instead.
2. **In-memory references only.** No filesystem, no network defaults.
3. **No application-shaped code.** If it looks like part of a queue/KV/Redis, you've gone too far.
4. **Worktree isolation.** Absolute working dir is the worktree path; never write to the main repo.
5. **Backwards compat.** Additive. No wire-format breaks. Existing tests stay green.

## What this rollout is NOT

- **Not** a Redis/SQS/DynamoDB spin-off — this is library expansion.
- **Not** speculative — every item has a documented consumer pull from the post-v0.8.0 gap analysis.
- **Not** a wire-format break.
