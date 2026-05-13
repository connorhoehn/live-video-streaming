# Rationale — why these ten phases, and how they unlock future spin-offs

## The strategic frame

distributed-core is the **application/coordination kernel** for distributed systems. Future consumers (queue systems, KV stores, wide-column stores, event routers) build on top.

Before this rollout, the kernel had two parallel partitioning models (Raft groups + ResourceRouter resources), one consensus protocol (Raft / CP), one weak-consistency model (CRDTs), one storage interface (queue-shaped only), and no formal coordinator pattern. Future consumers like a DynamoDB-style KV store or a Cassandra-style wide-column store would have to either fork the library or reinvent half of it.

This rollout adds the **missing primitives** so consumers can build SQS-likes, DynamoDB-likes, and Cassandra-likes by composition. **No spin-offs are built here.** The library ships interfaces + in-memory reference implementations; consumers bring storage backends and application semantics.

## What "library-side primitive" means

Per the F3 / websocket-gateway lesson: the library ships interfaces and in-memory reference implementations. It does NOT ship filesystem/RocksDB/LSM defaults. Consumers wire their own backends. This avoids the parallel-infra trap (where a library "default" becomes silently wired into production and competes with the consumer's real infrastructure).

Concretely: every brief in this rollout has a "library ships X / consumer brings Y" table. If a brief proposes shipping a filesystem default, that's a bug in the brief.

## Why these ten items, ordered this way

### Phase A — foundational types (no protocol surface)

| Item | Reason |
|---|---|
| **A1 `Partition<K>`** | Today's two parallel partitioning models (Raft groups, ResourceRouter resources) duplicate the concept of "key range owned by a node with replicas". Unifying them clarifies every downstream protocol. Foundational. |
| **A4 `ConsistencyLevel`** | Currently there's no language for callers to say "I want a quorum read" — the library is implicitly CP (Raft) or AP (CRDT). This enum is small but unblocks B1, B2, and any future protocol. |
| **A2 `KVStore<K,V>`** | `QueueStore` exists for queue-shaped storage. The same pattern (interface + memory reference + factory) is missing for keyed access with range queries. Without this, every future KV-shaped consumer reinvents the storage interface. |
| **A3 `RangePartitioner`** | `ConsistentHashRing` is hash-only. Range partitioning (DynamoDB sort keys, Cassandra clustering, ordered queues) needs a sibling that supports split/merge and ordered scans. |

Phase A is all type/interface work. Low risk, doesn't lock any protocol decisions. Lands cleanly in days, not weeks.

### Phase B — coordination protocols

| Item | Reason |
|---|---|
| **B1 `RequestCoordinator`** | The pattern "a node receives a request → picks replicas → fans out → aggregates" is reinvented by Raft, EntityRegistry, HintedHandoffQueue, and would be reinvented by every future consumer. A generic coordinator unifies the pattern. |
| **B2 Quorum protocol** | Library currently has only Raft (CP) for replication. Dynamo-style quorum (R+W>N with hinted handoff) is the AP-leaning alternative; without it, a DynamoDB-eventual-mode or Cassandra-like consumer would have to ship its own replication. |
| **B3 `ChangeFeed<K,V>`** + **C2 secondary-index hook** | Every modern data system ships a change feed (DynamoDB Streams, Cassandra CDC). Consumers need a per-partition append-only log of mutations they can tail. The C2 secondary-index hook is the lightest possible consumer of the feed; bundled because C2 is a single interface that depends on B3's contracts. |

Phase B is real protocol work. Each item is a multi-day commitment but well-bounded.

### Phase C — operational and advanced primitives

| Item | Reason |
|---|---|
| **C1 Anti-entropy / Merkle** | AP systems need background reconciliation; without it, divergent replicas accumulate forever. Required for any consumer using B2's quorum protocol over wall-clock-relevant timescales. |
| **C3 Cross-DC replication** | Cassandra-style multi-region active-active needs cross-cluster replication. Library has multi-AZ within one cluster only; cross-cluster needs a separate primitive that streams ChangeFeed mutations between clusters. |
| **C4 Multi-key transactions** | DynamoDB's `TransactWriteItems` and similar need cross-partition atomicity. Calvin-style deterministic ordering composes cleanly with Multi-Raft (each Raft group applies its slice of the ordered transaction). |
| **C5 LSM compaction primitives** | Persistent KV backends (and especially Cassandra-likes) need leveled compaction. Library doesn't ship the LSM tree itself; it ships the policy interface + leveled reference + scheduler so a consumer can plug in their tree. |

Phase C items are deferable individually, but they're scoped now so the whole arc lands together. Each one fills a gap a known consumer category (DynamoDB-likes, Cassandra-likes) would otherwise hit.

## What this rollout deliberately does NOT include

- **Worker pool / Lambda execution model** — Kubernetes is the runtime. This library is the application code k8s runs.
- **TargetInvoker / EventBridge-shaped routing** — application-layer composition. Consumers wire ChangeFeed + EventBus + their own targets.
- **JsonPathMatcher / rule engine** — pure utilities. Don't belong in this library.
- **AWS API/SDK shims** — that's spin-off territory.
- **Storage backends** — RocksDB, LSM trees, B-trees with disk: NOT in the library. Reference implementations are in-memory only. Consumers bring backends.

## Cross-system unlock matrix

| Future consumer | Phase A items used | Phase B items used | Phase C items used |
|---|---|---|---|
| **SQS-like queue** | A1, A2, A3, A4 | B1, B3 | C2 |
| **DynamoDB-like KV** | A1, A2, A3, A4 | B1, B2, B3 | C2, C3, C4, C5 |
| **Cassandra-like wide-column** | A1, A2, A3, A4 | B1, B2, B3 | C1, C2, C3, C5 |
| **EventBridge-like router** | A1 | B1 | (consumer-side composition) |

Every Phase A item is used by every consumer. Phase B is used by all data-system consumers. Phase C splits cleanly along consistency model (CP wants C4 transactions; AP wants C1 anti-entropy + C3 cross-DC; everyone wants C5 if they need persistence).

## Acceptance posture

This rollout ships **code, tests, and docs** — same posture as the foundation rollout. Per phase:

- All listed unit tests pass
- All listed integration tests pass
- `npx tsc --noEmit` clean
- Public API exports added to `src/index.ts`
- No `any` leaks; type parameters propagate
- Backwards compat: every existing test passes without modification

Each phase brief contains the explicit acceptance checklist for its item.

## What success looks like

After this rollout, an external consumer who wants to build (say) a Cassandra-like store can:

1. Pick a `Partition<K>` shape (range-partitioned, ordered keys, RF=3).
2. Wire a `KVStore<K,V>` backed by their LSM tree of choice, plumbed through `CompactionScheduler` with `LeveledCompactionPolicy`.
3. Use `QuorumProtocol` for replication with `LOCAL_QUORUM` semantics.
4. Wire `MerkleSyncer` for background read-repair.
5. Wire `CrossDCReplicator` for multi-region.
6. Optionally wire `ChangeFeed` consumers for their CDC story.

…all without touching distributed-core. The library is a flat platform of interfaces; the consumer is the only place application semantics live.
