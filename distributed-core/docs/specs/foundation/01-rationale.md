# Rationale — Why These Four Phases, In This Order

Short answer: every phase here makes at least one *current* consumer app concretely better. None of this is speculative platform work for hypothetical future spin-offs.

## The current-app benefit table

| Phase | App that benefits | What changes for them |
|---|---|---|
| **F1** Pluggable `RaftStateMachine` | `cluster-collab`, `chat`, `queue-worker` | Typed counter values, structured room state, queue messages — first-class instead of stuffed into entity-record `metadata` maps. Cleaner code, easier to test, type-safe. |
| **F3** CRDT type library | `chat`, `live-video`, `cluster-collab` | Presence as ORSet (concurrent-add-wins), participant set as ORSet, shared counters as PNCounter. Today these are hand-rolled in metadata with subtle bugs around concurrent mutations. |
| **F2** Multi-Raft coordinator | `live-video`, `chat`, `queue-worker` | **Biggest concrete win.** Today, all rooms in `live-video` share one Raft log — one slow room blocks all of them, one cross-AZ partition affects every room. Per-room Raft groups make rooms independently fault-tolerant. Same story for `chat` rooms and `queue-worker` partitions. |
| **F4** Hinted-handoff queue | `live-video`, `chat` | At-least-once delivery for cross-AZ messages. Today, `live-video` stats firehose drops messages when a node is briefly offline; F4 buffers them and replays on recovery. |

Every line in that table is a real improvement to apps in the `examples/` tree, not a hypothetical spin-off.

## Why this specific order

```
   F1 (Pluggable RaftStateMachine)
      │
      │ enables
      ▼
   F2 (Multi-Raft Coordinator)
   
   F3, F4 — independent of F1 and F2; ship in parallel
```

- **F1 first** because F2 needs it. Multi-Raft hosts *different* state machines per group (one group might be a queue, another a counter table). The pluggable interface is the gate.
- **F3 and F4 in parallel with F1** because they touch entirely different files. F3 is a new module; F4 is a sidecar to PeerMessaging. Neither blocks or is blocked by F1.
- **F2 last** because it's the largest architectural change and the highest risk. We want F1, F3, F4 stable before adding the multi-Raft surface.

## Why we rejected the other items from the original "8 things" list

The earlier brainstorm sketched 8 platform-leverage items. These four (F1, F3, F2, F4) are the ones that pass the "does this improve a current consumer app?" test. The four we *rejected*:

| Rejected item | Why |
|---|---|
| Read coordinator with read repair | Niche. Current apps either use Raft (linearizable, doesn't need it) or accept eventual consistency from PubSub. No current app feels the lack. |
| Anti-entropy / Merkle trees | `room-ownership` (CRDT) could marginally benefit, but it's not a current pain point. Build when a real consumer pulls. |
| Storage engine abstraction (SSTable+memtable+compaction) | All current apps fit in memory or use Raft WAL. Premature complexity. Re-evaluate when a Cassandra-style spin-off is on the table. |
| Auto-partition split/merge | Premature; current apps have fixed partition counts and aren't scale-bound. Hard distributed-systems problem; doing it without a concrete user is asking to ship subtle bugs. |

These four return to consideration when a concrete spin-off (likely SQS or Cassandra) needs them. Until then, they're tracked in the `README.md` Backlog section.

## Integration pattern — REQUIRED for all subsystems with persistence or transport

Foundation phases must integrate with **existing consumer infrastructure**, not build parallel infra. Specifically:

- **Persistence**: consumers (e.g., websocket-gateway) already have `SnapshotManager` (Redis hot-cache + DynamoDB cold storage with gzip + threshold-based snapshotting). The library MUST expose persistence as **interfaces with in-memory reference implementations**. Do NOT ship a filesystem default — filesystem defaults invite "just for now" production wiring. In-memory references are obviously test-only.

- **Transport (pubsub)**: consumers have an existing `crdt-sync` topic on `MessageRouter` that Y.js rides. The library MUST expose transport as **`PubSubLike` interfaces**, and the topic name MUST be caller-provided so the consumer can publish to its existing topic — DO NOT introduce parallel topics.

- **Two persistence interfaces, not one**:
  - `SnapshotStore` — for snapshot-shaped data (key → encoded state, idempotent overwrite). Used by future `PersistentCrdtAdapter`, snapshot manager.
  - `QueueStore` — for queue-shaped data (per-target FIFO with append, peek, ack/drain). Used by `HintedHandoffStore`.
  
  These have different access patterns — forcing one interface produces a lowest-common-denominator API that fits neither.

- **Design interfaces from the consumer side**: when retrofitting an interface around an existing implementation, look at what the consumer's existing contract (e.g., `SnapshotManager.encode`/`snapshot`/`hydrate`/`evict`) actually exposes. Match the consumer; do not force the consumer to adapt to the library's filesystem-shaped interface.

- **Clocks**: use HLC (Hybrid Logical Clock) for any ordering. Do NOT use `Date.now()` or wall-clock comparisons for causality decisions.

Out of scope, permanently:
- Documents, sequences, rich text, JSON CRDTs → **Y.js** owns this domain
- Awareness / cursor-shaped ephemeral state → **y-protocols Awareness** owns this
- Presence → existing **PresenceService** (heartbeat + TTL) owns this; do NOT use ORSet for presence
- Room ownership → **RebalanceManager + EntityRegistry** (Raft-style placement) owns this

## What this rollout does NOT promise

- It doesn't make distributed-core a Cassandra-replacement, SQS-replacement, or Redis-replacement.
- It doesn't ship CQL, RESP, or HTTP/JSON API surfaces — those belong to spin-offs.
- It doesn't add scale-out auto-partitioning. Current apps stay where they are operationally; multi-Raft just lets a single cluster host more independent Raft groups.

## What it DOES promise

- `live-video` gets fault-isolated rooms (F2)
- `chat` gets fault-isolated rooms + ORSet presence (F2 + F3)
- `cluster-collab` gets typed counter state machines (F1) and cluster-wide PNCounter for shared totals (F3)
- `queue-worker` gets per-partition Raft groups (F2)
- All apps with cross-AZ delivery get at-least-once via hinted handoff (F4)
- Future spin-offs (Cassandra, SQS, sharded Redis) start with ~30–50% less code because the heavy lifting is in the core (a side benefit, not the primary justification)

## Effort summary

| Phase | Core LOC | Tests LOC | Wall time | Risk |
|---|---|---|---|---|
| F1 — Pluggable `RaftStateMachine` | ~400 (refactor) | ~600 | 5–8 days | Low — pure refactor with backwards-compat alias |
| F3 — CRDT type library | ~1,500 | ~2,000 | 7–10 days | Low — self-contained, well-known patterns |
| F2 — Multi-Raft coordinator | ~2,500 | ~2,500 | 3–4 weeks | **High** — wire-format change, RPC multiplexing, careful concurrency |
| F4 — Hinted-handoff queue | ~700 | ~900 | 5–7 days | Medium — durable queue semantics, recovery edge cases |
| **Total** | ~5,100 | ~6,000 | **~7 weeks** (1 dev) | — |

With agent-driven parallelism (Round 1: 4 agents on F1+F3+F4, Round 2: 3 agents on F2), realistic wall time is **~4 weeks**.

## Risks

1. **F2 wire-format change is hard to roll back.** Mitigation: ship in two passes — `groupId` optional (defaulting to `'default'`) initially; only after a release with all consumers migrated, make it required.

2. **F1 refactor risk.** A poorly-done refactor of `RaftStateMachine` could break every existing consumer. Mitigation: backwards-compat alias (`export const RaftStateMachine = EntityStateMachine`), full unit + integration suite must pass with zero changes before merging.

3. **F3 CRDT correctness.** Subtle merge bugs in CRDTs are notorious — they'd violate the AP promise of `chat` presence. Mitigation: property-based tests verifying the three CRDT merge laws (idempotent, commutative, associative) over 1000+ random sequences per type.

4. **F4 durable queue corruption.** A crashed process mid-enqueue leaves a partial record. Mitigation: same recovery path as `RaftLog` (truncate trailing partial record on restart).

5. **Scope creep on F2.** "While we're in here, let's also do auto-partition split..." Mitigation: explicit out-of-scope list in the F2 brief; rejected items stay in the backlog.

## Acceptance for the rollout as a whole

After all four phases ship:

1. `RaftClusterHarness` accepts a state-machine factory; users wire up custom typed state machines without forking the harness
2. CRDT primitives are documented in `docs/API.md` with worked examples
3. `MultiRaftCoordinator` is the canonical way to set up Raft; `RaftEntityRegistry` becomes a thin wrapper that creates a default group
4. At least one example app demonstrates each new capability:
   - F1 → custom state machine in test code
   - F3 → ORSet-backed presence in `chat` (separate PR can do this)
   - F2 → per-room groups in `live-video` (separate PR)
   - F4 → at-least-once stats in `live-video` (separate PR)
5. Full test suite (unit + integration + multi-AZ) all pass; no regressions in `partition-correctness`, `chaos-partition-heal`, `multi-az-end-to-end`
