# Rationale — why these ten primitives, what they unlock

## Strategic frame

After v0.8.0 shipped Phase A/B/C, the gap analysis surfaced ~10 follow-up primitives that would either:
1. Help **multiple** future spin-offs (Tier 1)
2. Provide a **big single-spin-off unlock** (Tier 2)
3. Close **legacy deferrals** with the rigor they deserve (Tier 3)

The discipline holds: these all have a documented consumer pull. None speculative. None application-shaped.

## What these ten unlock per spin-off

| # | Item | SQS | DynamoDB | Cassandra | Redis | EventBus consumers |
|---|---|---|---|---|---|---|
| U1 | Per-key TTL | ✓ visibility / delay queues | ✓ item TTL | ✓ TTL clauses | ✓ EXPIRE | — |
| U2 | RetryBackoffQueue | ✓ DLQ | ✓ Streams retry | ✓ hinted handoff backoff | — | ✓ target retry |
| U3 | raftFanOut adapter | ✓ if SQS-on-Raft | ✓ strong-consistency path | ✓ LWT | ✓ Redis-on-Raft | — |
| U4 | Async leader-follower | — | ✓ eventual mode | — | ✓ master-replica | — |
| U5 | Conditional write / CAS | — | ✓ ConditionExpression | ✓ Lightweight Tx | — | — |
| U6 | Paginated cursor | — | ✓ LastEvaluatedKey | ✓ paging state | ✓ SCAN | — |
| U7 | Tiered + time-window | — | — | ✓ STCS, TWCS | — | — |
| U8 | Zone-aware consistency | — | ✓ Global Tables | ✓ LOCAL/EACH_QUORUM | — | — |
| U12 | Schema registry | ✓ SQS message attrs validation | ✓ DynamoDB Streams | ✓ schema-bound writes | — | ✓ general |
| U13 | Causal-stable tombstone GC | — | — | ✓ tombstone GC | — | — |

Every item has at least one identified consumer. Multiple items have 3+.

## After v0.9.0, the spin-off LOC budgets become

| Spin-off | After v0.8.0 | After v0.9.0 | Delta |
|---|---|---|---|
| **DynamoDB** | ~22-28k LOC | ~17-22k LOC | -5k from U5 + U6 + U2 |
| **Cassandra** | ~22-25k LOC | ~16-19k LOC | -6k from U5 + U7 + U8 + U13 |
| **SQS** | ~17-20k LOC | ~14-17k LOC | -3k from U1 + U2 |
| **Redis (compat)** | ~23-25k LOC | ~17-19k LOC | -6k from U1 + U4 + U6 |

DynamoDB and Cassandra both fit comfortably under 20k. SQS becomes a weekend project. Redis-compat becomes feasible without inventing async master-replica.

## What this rollout deliberately does NOT include

- **AOF-style command log** — Redis-specific; defer until Redis spin-off pulls
- **Whole-database snapshot lifecycle** — Redis RDB-shaped; defer
- **Bloom filters** — Cassandra-specific read-path optimization; defer
- **Specific data structures** — Redis lists/sets/etc.; consumer territory
- **Wire protocols** — RESP, CQL, AWS JSON; application surface
- **Query language parsers** — application surface
- **Real LSM trees** — interfaces only is the rule

## Discipline rules

Same as v0.8.0:
1. Library ships interfaces + in-memory references; consumers bring backends.
2. No application-shaped code.
3. No filesystem defaults.
4. Backward-compat. Additive. Existing tests stay green.

## Acceptance posture

- All listed unit tests pass
- All integration tests pass (where applicable)
- `npx tsc --noEmit` clean
- Public API exports added to `src/index.ts`
- No `any` leaks
- Backwards compat: every existing test passes without modification

**U13 has the higher rigor bar:** comprehensive property-based test suite + day-1 CI inclusion. See its brief for the explicit test list.

## What success looks like

After v0.9.0, an external consumer who wants to build a Cassandra-like store can:

1. Choose `Partition<K>` with hash-slot mapping.
2. Pick storage: `KVStore<K,V>` with `SizeTieredCompactionPolicy` for write-heavy or `TimeWindowCompactionPolicy` for time-series tables.
3. Replicate via `QuorumProtocol` with `LOCAL_QUORUM` consistency (zone-aware via U8).
4. Background-reconcile with `MerkleSyncer`.
5. Cross-region with `CrossDCReplicator`.
6. CAS / LWT via U5's `ConditionalProtocol`.
7. Async secondary indexes via `ChangeFeed` + `SecondaryIndexHook`.
8. Multi-key `BATCH` via C4's `TransactionCoordinator`.
9. TTL via U1.
10. Tombstone GC via U13.

…all without touching distributed-core. The library is the platform; the consumer is the only place application semantics live.
