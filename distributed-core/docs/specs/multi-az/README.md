# Multi-AZ Support — Design and Execution Plan

This directory contains the full design and per-phase execution briefs for adding production-grade multi-AZ (3 availability zone) support to distributed-core. The work is organized so each phase can be handed to an independent implementation agent with sufficient context to execute without re-deriving the design.

## Documents

| File | Purpose | Audience |
|---|---|---|
| [`00-system-context.md`](./00-system-context.md) | Architecture map of the current consistency stack — every load-bearing primitive, where AZ-blind assumptions live | All agents (read first) |
| [`01-use-cases.md`](./01-use-cases.md) | Sample apps + workload taxonomy. Drives why each design choice was made | All agents (skim) |
| [`02-design.md`](./02-design.md) | Master design proposal: principles, topology model, per-subsystem changes, risks | All agents (read fully) |
| [`precursor-raft-fixes.md`](./precursor-raft-fixes.md) | Two Raft correctness bugs that must land before Phase 1 | Precursor agent |
| [`phases/P1-topology-foundation.md`](./phases/P1-topology-foundation.md) | Bootstrap config + `ZoneTopology` service + ClusterManager wiring | Wave 1 |
| [`phases/P2-resilience.md`](./phases/P2-resilience.md) | Failure-detector zone grace window + stratified gossip fanout | Wave 2 |
| [`phases/P3-placement-quorum.md`](./phases/P3-placement-quorum.md) | `ZoneSpreadPlacement` + `ZoneQuorumPolicy` + `QuorumDistributedLock` opt-in | Wave 3 |
| [`phases/P4-replication-policies.md`](./phases/P4-replication-policies.md) | Zone-aware Raft replication batching + CRDT zone-aware tombstone TTL | Wave 4 |
| [`phases/P5-bounded-staleness-reads.md`](./phases/P5-bounded-staleness-reads.md) | New follower-read mode for read-heavy apps with explicit staleness contract | Wave 5 |
| [`phases/P6-app-validation.md`](./phases/P6-app-validation.md) | Multi-AZ scenarios for each sample app + canonical 3+3+3 docs | Wave 6 |

## Execution model

Each phase brief is **self-contained** for an agent: it lists the files to touch, the API additions in concrete TypeScript signatures, the test scenarios to add, and the acceptance criteria. An agent should be able to run with one phase brief plus the three context docs (`00`, `01`, `02`).

**Order matters.** P1 establishes the topology foundation that everything else consults. P2 can in principle ship in parallel with P1 but is easier sequentially. P3–P5 each depend on P1; otherwise they're independent of each other. P6 is the validation lap and runs after at least P1+P3 have landed.

**Precursor first.** [`precursor-raft-fixes.md`](./precursor-raft-fixes.md) covers the two Raft correctness bugs (quorum-vs-config and CheckQuorum) that landed mid-design. They MUST be merged before P1 because P1's foundation assumes these are in place.

## Phase status

```
[ ] Precursor — Raft correctness fixes (Bug 1 + Bug 2 + harness helper)
[ ] P1 — Topology foundation
[ ] P2 — Resilience (zone grace + gossip stratification)
[ ] P3 — Placement + zone quorum
[ ] P4 — Replication policies (Raft batching + CRDT tombstone TTL)
[ ] P5 — Bounded-staleness follower reads
[ ] P6 — App validation + 3+3+3 docs
```

## Briefing an agent

When dispatching an agent for a phase, give them:

1. The path to their phase brief (`phases/P{N}-*.md`)
2. The three context docs (`00`, `01`, `02`)
3. The state of all earlier phases — completed, in flight, or not started

A reasonable agent prompt template:

```
Implement Phase {N} from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P{N}-*.md.

Context required reading (in order):
1. docs/specs/multi-az/00-system-context.md
2. docs/specs/multi-az/01-use-cases.md
3. docs/specs/multi-az/02-design.md
4. docs/specs/multi-az/phases/P{N}-*.md  ← your brief

Earlier phases that have shipped: P1, P2, ...

Acceptance criteria are in your brief. Don't expand scope. If you find an unstated dependency on an earlier phase, surface it instead of working around it.
```

## Out of scope for this design

Documented in `02-design.md` §9, but the headline list:
- Cross-region (multi-region) support — different latency budgets, different durability story, separate project
- Zone-weighted Raft voting — low real-world value vs. just deploying 3+3+3
- Automatic rebalancing on AZ recovery — hooks exist; policy left to applications
