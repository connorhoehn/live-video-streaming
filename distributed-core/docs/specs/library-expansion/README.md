# Library Expansion — Phase A/B/C Design and Execution Plan

Adds **ten library-side primitives** to distributed-core that let consumers roll their own queue / KV / wide-column data systems (SQS-likes, DynamoDB-likes, Cassandra-likes) without forking, and without distributed-core shipping any application-shaped code.

The work is organized so all ten phases can be handed to independent implementation agents, each in its own worktree, with sufficient context to execute without re-deriving the design.

## What this rollout adds

| # | Code | Item | Phase | LOC |
|---|---|---|---|---|
| 1 | A1+A4 | `Partition<K>` + `ConsistencyLevel` | A | ~800 |
| 2 | A2 | `KVStore<K,V>` interface + `MemoryKVStore` | A | ~400 |
| 3 | A3 | `RangePartitioner` + scan iterator | A | ~500 |
| 4 | B1 | `RequestCoordinator` | B | ~400 |
| 5 | B2 | Quorum read/write protocol | B | ~800 |
| 6 | B3+C2 | `ChangeFeed<K,V>` + secondary-index hook | B/C | ~650 |
| 7 | C1 | Anti-entropy / Merkle sync | C | ~600 |
| 8 | C3 | Cross-DC replication | C | ~1000 |
| 9 | C4 | Multi-key transactions (Calvin-style) | C | ~1500 |
| 10 | C5 | LSM compaction primitives | C | ~600 |

**Total ~7,250 LOC across 10 agents.**

## Documents

| File | Purpose | Audience |
|---|---|---|
| [`00-system-context.md`](./00-system-context.md) | Architecture map: where existing primitives live (Multi-Raft, ResourceRouter, QueueStore, etc.), and the seams the new primitives extend. **Includes the paper interface contracts for every Phase A/B/C item — every agent codes against these contracts.** | All agents (READ FIRST) |
| [`01-rationale.md`](./01-rationale.md) | Why these ten items, what they unlock, the interface-driven discipline | All agents (skim) |
| [`phases/A1-A4-partition-consistency.md`](./phases/A1-A4-partition-consistency.md) | `Partition<K>` + `ConsistencyLevel` foundational types | Agent 1 |
| [`phases/A2-kvstore.md`](./phases/A2-kvstore.md) | `KVStore<K,V>` interface + `MemoryKVStore` reference | Agent 2 |
| [`phases/A3-range-partitioner.md`](./phases/A3-range-partitioner.md) | `RangePartitioner` + scan iterator | Agent 3 |
| [`phases/B1-request-coordinator.md`](./phases/B1-request-coordinator.md) | Generic `RequestCoordinator` pattern | Agent 4 |
| [`phases/B2-quorum-protocol.md`](./phases/B2-quorum-protocol.md) | Quorum read/write protocol | Agent 5 |
| [`phases/B3-C2-change-feed.md`](./phases/B3-C2-change-feed.md) | `ChangeFeed<K,V>` + secondary-index hook | Agent 6 |
| [`phases/C1-anti-entropy.md`](./phases/C1-anti-entropy.md) | Anti-entropy / Merkle sync | Agent 7 |
| [`phases/C3-cross-dc-replication.md`](./phases/C3-cross-dc-replication.md) | Cross-DC replication | Agent 8 |
| [`phases/C4-multi-key-transactions.md`](./phases/C4-multi-key-transactions.md) | Multi-key transactions | Agent 9 |
| [`phases/C5-lsm-compaction.md`](./phases/C5-lsm-compaction.md) | LSM compaction primitives | Agent 10 |

## Execution model

Each phase brief is **self-contained** for an agent: file list, concrete TypeScript signatures, behavior changes, test plan, acceptance criteria. An agent should be able to run with one phase brief plus the two context docs.

**Concurrency model**: all 10 agents run in parallel worktrees. Each agent codes against the **paper interface contracts** in `00-system-context.md`. Downstream agents stub their dependencies; merge order is governed by the wave plan below.

**The interface contracts in `00-system-context.md` are LAW**. If an agent thinks an upstream contract is wrong, they SURFACE the disagreement back; they DO NOT silently change the contract. This is the lesson from F3a/F3b API divergence on the foundation rollout.

## Wave dispatch plan

### Round 1 — 10 parallel agents (one per item)

All ten agents launched concurrently in worktrees `../dc-expand-{a1a4,a2,a3,b1,b2,b3c2,c1,c3,c4,c5}`.

### Merge waves (sequential, after agents return)

| Wave | Items | Why |
|---|---|---|
| 1 | A1+A4, A2, A3, B3+C2 | foundational — no upstream deps |
| 2 | B1, C5, C1 | depends on Wave 1 |
| 3 | B2, C3 | depends on Wave 2 |
| 4 | C4 | depends on Wave 3 (B1 + B2) |

Per wave: pull agent's worktree branch, run integration suite, merge to main, push.

## Phase status

```
[ ] A1+A4 — Partition + ConsistencyLevel
[ ] A2    — KVStore interface + MemoryKVStore
[ ] A3    — RangePartitioner + scan iterator
[ ] B1    — RequestCoordinator
[ ] B2    — Quorum read/write protocol
[ ] B3+C2 — ChangeFeed + secondary-index hook
[ ] C1    — Anti-entropy / Merkle sync
[ ] C3    — Cross-DC replication
[ ] C4    — Multi-key transactions
[ ] C5    — LSM compaction primitives
```

## Briefing an agent

Sample prompt template:

```
Implement {item} from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/{file}.

Required reading (in order):
1. docs/specs/library-expansion/00-system-context.md  ← interface contracts you depend on
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/{your-brief}

Your worktree is {path}. ABSOLUTE WORKING DIR is the worktree path; do
NOT write to /Users/dev/Projects/distributed-core (the main
repo). All edits go in the worktree.

Acceptance criteria are in your brief. Don't expand scope. Upstream
interfaces in 00-system-context.md are LAW — if you think one is wrong,
SURFACE it instead of changing it.

If you find an unstated dependency, surface it in your final report
rather than working around it.
```

## What this is NOT

- **Not** a Cassandra/SQS/DynamoDB spin-off. These ten phases land *in* distributed-core; spin-offs are out of scope.
- **Not** speculative — every phase is a primitive that future consumers compose, with a defined interface contract and a reference implementation.
- **Not** a wire-format break. New types are additive; existing code keeps compiling via type aliases / default type parameters.

## Out-of-scope items already considered and rejected

- AWS SDK / wire-format compatibility — that's spin-off territory
- Worker-pool driver / Lambda execution model — k8s is the runtime
- TargetInvoker / EventBridge-shaped routing — application-layer composition
- JSON-path matcher — pure utility, doesn't need to live here
- Filesystem / RocksDB / LSM backend implementations — interfaces only; consumers bring backends
