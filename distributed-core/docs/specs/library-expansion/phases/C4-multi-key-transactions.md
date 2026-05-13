# Phase C4 — Multi-key transactions (Calvin-style)

## Goal

Ship a deterministic transaction coordinator that ships ordered transactions to per-partition executors. Calvin-style — global ordering via a sequencer, per-partition apply. Composes cleanly with Multi-Raft.

## Why Calvin, not 2PC

- Two-phase commit requires distributed locks and a coordinator that survives partition. Hard to compose with Raft groups; high tail latency.
- Calvin: every node observes the same global order of transactions; each partition independently applies its slice of each transaction. Atomicity follows from determinism — if the order says tx-42 ops on partition A then partition B, every replica of A and every replica of B applies in that order.
- The sequencer is the new piece. Library ships the coordinator + sequencer interface; consumers wire the actual sequencer (single-leader Raft group, totally-ordered broadcast, or external service).

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract C4; depends on A1, B1, B2
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/cluster/raft/multi/MultiRaftCoordinator.ts` — example of where per-partition ordering lives
4. `src/cluster/raft/multi/RaftGroup.ts` — typed propose pattern; reference for sequencer composition

## Paper-contract dependencies

- **A1** — `PartitionId`
- **B1** — `RequestCoordinator` (used by callers, not directly by C4)
- **B2** — `QuorumProtocol` (an alternative executor, but not directly imported)

Code against contracts in `00-system-context.md`.

## Files to create

### Source
- `src/cluster/transaction/TransactionCoordinator.ts` — main class
- `src/cluster/transaction/types.ts` — `Transaction<TOp>`, `TransactionId`, `TransactionResult`, `TransactionStepResult`
- `src/cluster/transaction/TransactionSequencer.ts` — interface + `LocalSequencer` reference impl
- `src/cluster/transaction/TransactionExecutor.ts` — interface
- `src/cluster/transaction/index.ts` — barrel exports

### Tests
- `test/unit/cluster/transaction/TransactionCoordinator.unit.test.ts`
- `test/unit/cluster/transaction/LocalSequencer.unit.test.ts`
- `test/integration/cluster/transaction/two-partition-tx.integration.test.ts`

### Public exports
- Add to `src/index.ts`: `TransactionCoordinator`, `TransactionSequencer`, `LocalSequencer`, `TransactionExecutor`, `Transaction`, `TransactionId`, `TransactionResult`, `TransactionStepResult`

## Concrete signatures

Lift the contract from `00-system-context.md` section C4 verbatim.

### `LocalSequencer` reference

```ts
// src/cluster/transaction/TransactionSequencer.ts
/**
 * In-memory monotonic sequencer. NOT distributed — fine for tests and
 * single-node consumers. Distributed consumers wire a Raft-backed
 * sequencer (typically a dedicated RaftGroup with command type 'tx-append').
 */
export class LocalSequencer implements TransactionSequencer {
  private next = 0;
  async append(tx: Transaction<unknown>): Promise<number>;
  current(): number;
}
```

### Implementation notes

- `submit(tx)`:
  1. `const order = await sequencer.append(tx)` — global ordering point
  2. `const partitions = partitionsFor(tx)` — set of partitions touched
  3. For each partition (sorted by id for determinism):
     - `const stepResult = await executor.apply(partition, op, order)` for each op routed to that partition
     - Collect results
  4. Aggregate: status = `'committed'` if all steps succeed, else `'aborted'`
  5. Return `TransactionResult`
- The coordinator does NOT impose isolation — it relies on determinism: every replica applies the ordered ops in the same order, and the executor is responsible for being deterministic.
- The `executor` is consumer-supplied. For the in-memory test executor, it's a function over a `Map<K, V>` per partition. For Raft-backed: it's a wrapper that proposes a "tx-step" command on the partition's RaftGroup with the ordered txOrder as part of the command.
- Read locks / write locks / MVCC: NOT in the library. Calvin's correctness story is determinism — if the executor is deterministic and the order is global, you don't need locks. Consumers that need read-your-writes within a tx have to wire a per-tx scratchpad themselves.
- Metrics: `tx.submitted.total`, `tx.committed.total`, `tx.aborted.total`, `tx.duration` (histogram), `tx.steps` (gauge per submission)

### Op routing

`partitionsFor(tx)` is consumer-supplied. The library doesn't try to infer partitions from op shape — the consumer defines op shape.

The coordinator routes each op to its partition by calling `partitionsFor` on the whole tx (which returns a unique list of partition ids), then loops over ops and matches them. The agent should clarify: does the coordinator route ops one-by-one or send the whole list of ops-for-this-partition in one executor call?

**Decision**: the executor takes a single op + txOrder per call. Multiple calls per tx (one per op routed to that partition). Caller-driven. Simpler API. If a partition gets 3 ops in tx-42 and 2 ops in tx-43, the executor sees 5 calls in order: 42-op0, 42-op1, 42-op2, 43-op0, 43-op1.

This means: ops in a tx must carry their partition affinity in their shape. The op type is `TOp` — generic — so the consumer encodes partition into ops however they prefer. The coordinator only needs `partitionsFor(tx)` to return the unique set, but ALSO a `partitionForOp(op)` callback to route individual ops. **Add this to the constructor**:

```ts
constructor(opts: {
  sequencer: TransactionSequencer;
  executor: TransactionExecutor<TOp>;
  partitionsFor: (tx: Transaction<TOp>) => readonly PartitionId[];
  partitionForOp: (op: TOp) => PartitionId; // ← add this
  metrics?: MetricsRegistry;
});
```

Surface this addition in your final report as a refinement to the paper contract — the original spec was missing the per-op routing seam.

## Test plan

### `LocalSequencer.unit.test.ts`
- `append` returns 0, 1, 2, 3 for sequential calls
- `current` returns the last assigned + 1 (or the next-to-assign — pick one and document)
- Concurrent appends are still totally ordered (JS event loop serializes)

### `TransactionCoordinator.unit.test.ts`
Mock `executor`, `sequencer`. Build a 2-partition setup.
- 1-op tx hitting partition A: 1 executor call, status committed
- 3-op tx (2 on A, 1 on B): 3 executor calls in submission order, all committed
- Executor throws on op 2: subsequent ops still attempted, status = aborted, abort step recorded
- Order propagation: `txOrder` increases monotonically across submitted txs
- `partitionsFor` returning empty array: no executor calls, status committed (degenerate)

### Integration test
`two-partition-tx.integration.test.ts`:
- Two in-memory `Map<K,V>` partitions A and B
- `executor.apply(partition, op, txOrder)` does the K/V mutation
- Submit tx { ops: [putA, putB] }
- Verify both maps reflect the mutation
- Submit two interleaved txs (each touching both partitions); verify deterministic ordering on both partitions

## Acceptance

- [ ] All listed unit tests pass
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] `partitionForOp` addition surfaced in final report

## Out of scope

- Don't implement read-your-writes inside a tx — that's executor-side
- Don't implement abort/rollback — Calvin doesn't have abort; tx fails are surfaced via `TransactionStepResult.status = 'failed'`
- Don't ship a distributed sequencer — `LocalSequencer` is the reference; distributed-sequencer is a follow-up
- Don't try to optimize for cross-partition deadlock prevention — Calvin sidesteps this by determinism
- Don't ship pessimistic / optimistic concurrency control primitives

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase C4 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/C4-multi-key-transactions.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (sections C4, A1, B1, B2 are LAW)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/C4-multi-key-transactions.md (your brief)

You depend on B1 and B2 (concurrent worktrees). Calvin-style only —
no 2PC, no locks. Determinism is the whole correctness story.

The brief adds a `partitionForOp` constructor field; surface this in
your final report as a contract refinement.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
