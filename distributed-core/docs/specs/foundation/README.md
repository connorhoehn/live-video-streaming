# Foundation Phases — Design and Execution Plan

This directory contains the design and per-phase execution briefs for adding **four foundational capabilities** to distributed-core that strengthen the platform for both current consumer apps AND future spin-offs (Cassandra, SQS, sharded Redis, etc.).

The work is organized so each phase can be handed to an independent implementation agent with sufficient context to execute without re-deriving the design.

## What this rollout adds

| Phase | What | Order | Wall time |
|---|---|---|---|
| **F1** | Pluggable `RaftStateMachine` interface | first (foundational) | 5–8 days |
| **F3** | CRDT type library (GCounter, PNCounter, GSet, ORSet, LWWMap, etc.) | parallel with F1 | 7–10 days |
| **F4** | Hinted-handoff queue for at-least-once cross-AZ delivery | parallel with F1 | 5–7 days |
| **F2** | Multi-Raft coordinator | after F1 merges | 3–4 weeks |

**Why this order**: F1 is the enabler; F2 cannot start until F1 lands because multi-Raft hosts different state machines per group. F3 and F4 are independent of F1 and ship in parallel.

## Documents

| File | Purpose | Audience |
|---|---|---|
| [`00-system-context.md`](./00-system-context.md) | Architecture map of the current Raft + state-machine + transport layers; where the extension points already live and what's missing | All agents (read first) |
| [`01-rationale.md`](./01-rationale.md) | Why these four phases, ordered this way; what current consumer apps gain | All agents (skim) |
| [`phases/F1-pluggable-state-machine.md`](./phases/F1-pluggable-state-machine.md) | Pluggable `IRaftStateMachine` + base class refactor | Wave A |
| [`phases/F3-crdt-library.md`](./phases/F3-crdt-library.md) | CRDT primitives library | Wave B |
| [`phases/F4-hinted-handoff.md`](./phases/F4-hinted-handoff.md) | Hinted-handoff durable queue | Wave D |
| [`phases/F2-multi-raft-coordinator.md`](./phases/F2-multi-raft-coordinator.md) | Multi-Raft coordinator | Wave C (after F1) |

## Execution model

Each phase brief is **self-contained** for an agent: file list, concrete TypeScript signatures, behavior changes, test plan, acceptance criteria. An agent should be able to run with one phase brief plus the two context docs (`00`, `01`).

**Order matters for F2 only.** F1, F3, F4 can run in parallel. F2 must wait for F1.

## Phase status

```
[ ] F1 — Pluggable RaftStateMachine
[ ] F3 — CRDT library
[ ] F4 — Hinted-handoff queue
[ ] F2 — Multi-Raft coordinator (gated on F1)
```

## Wave dispatch plan

### Round 1 — 4 parallel agents

| Agent | Phase | Scope |
|---|---|---|
| 1 | F1 | Pluggable `IRaftStateMachine`, abstract base, refactor existing `RaftStateMachine` to `EntityStateMachine` (alias for backwards-compat) |
| 2 | F3a | Simple CRDTs: GCounter, PNCounter, GSet, TwoPhaseSet, LWWRegister |
| 3 | F3b | Complex CRDTs + sync adapter: ORSet, LWWMap, CrdtSyncAdapter |
| 4 | F4 | HintedHandoffQueue + PeerMessaging integration |

Round 1 goal: ship F1, F3, F4 in ~10 days of wall time.

### Round 2 — 3 parallel agents (gated on F1 merging)

| Agent | Phase | Scope |
|---|---|---|
| 5 | F2a | `MultiRaftCoordinator` + `RaftGroup` core (new package) |
| 6 | F2b | `RaftRpcRouter` multiplexing + wire-format `groupId` field |
| 7 | F2c | Harness multi-group support + integration tests + `RaftEntityRegistry` migration to use coordinator with default group |

Round 2 goal: ship F2 in ~3 weeks of wall time.

## Briefing an agent

When dispatching, provide:

1. The path to their phase brief (`phases/F{N}-*.md`)
2. The two context docs (`00`, `01`)
3. The state of all earlier phases — completed, in flight, or not started

Sample prompt template:

```
Implement Phase F{N} from /Users/dev/Projects/distributed-core/docs/specs/foundation/phases/F{N}-*.md.

Required reading (in order):
1. docs/specs/foundation/00-system-context.md
2. docs/specs/foundation/01-rationale.md
3. docs/specs/foundation/phases/F{N}-*.md (your brief)

Earlier phases shipped: {list}.

Acceptance criteria are in your brief. Don't expand scope. If you find an unstated dependency on an earlier phase, surface it instead of working around it.
```

## What this is NOT

- **Not** a Cassandra/SQS/Redis spin-off. These four phases land *in* distributed-core; spin-offs come later.
- **Not** speculative. Every phase has concrete benefits for at least one current consumer app (`live-video`, `chat`, `cluster-collab`, `queue-worker`). See `01-rationale.md`.
- **Not** a wire-format break for existing single-Raft users. F2's `groupId` is added as optional initially, defaulting to `'default'` for backwards compat.

## Backlog (deferred)

The following items were considered but rejected for this rollout — see `01-rationale.md` for the reasoning:

- Read coordinator with read repair (low ROI for current apps)
- Anti-entropy / Merkle tree sync (no current pain point)
- Storage engine abstraction (premature)
- Auto-partition split/merge (premature; needs F2 first anyway)
- Cross-Raft-group transactions (deferred until a spin-off needs it)
