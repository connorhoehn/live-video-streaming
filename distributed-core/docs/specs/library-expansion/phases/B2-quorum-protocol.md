# Phase B2 — Quorum read/write protocol

## Goal

Ship a Dynamo-style quorum protocol: coordinator sends an op to RF replicas, waits for R (read) or W (write) acks, falls back to hinted handoff for unavailable replicas. Pluggable replica RPC and aggregator.

## Why

Library currently has only Raft (CP) for replication. Consumers building DynamoDB-eventual-mode or Cassandra-like systems need an AP-leaning replication path with R+W>N tunable consistency.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract section B2; depends on A1, A4, B1
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/messaging/handoff/HintedHandoffQueue.ts` — used directly for unavailable-replica fallback
4. `src/messaging/peer/PeerMessaging.ts` — RPC pattern reference (don't depend on this directly; the replicaOp callback abstracts transport)
5. `src/monitoring/metrics/MetricsRegistry.ts`

## Paper-contract dependencies

- **A1** — `Partition<K>`, `NodeId`
- **A4** — `ConsistencyLevel`, `ConsistencyAware`, `UnsupportedConsistencyError`
- **B1** — `RequestCoordinator`, `FanOut` (used as the integration target; B2 ships a `quorumFanOut` factory that produces a `FanOut` for B1)

Code against contracts in `00-system-context.md`. All upstream items are being built concurrently in their own worktrees.

## Files to create

### Source
- `src/cluster/quorum/QuorumProtocol.ts` — main class
- `src/cluster/quorum/types.ts` — `ReplicaOp`, `ResponseAggregator`, `QuorumNotReachedError`
- `src/cluster/quorum/quorumFanOut.ts` — adapter that wraps `QuorumProtocol` as a `FanOut` for `RequestCoordinator`
- `src/cluster/quorum/index.ts` — barrel exports

### Tests
- `test/unit/cluster/quorum/QuorumProtocol.unit.test.ts`
- `test/integration/cluster/quorum/quorum-with-handoff.integration.test.ts`

### Public exports
- Add to `src/index.ts`: `QuorumProtocol`, `ReplicaOp`, `ResponseAggregator`, `QuorumNotReachedError`, `quorumFanOut`

## Concrete signatures

Lift the contract from `00-system-context.md` section B2 verbatim. Do not change.

### `quorumFanOut` adapter

```ts
// src/cluster/quorum/quorumFanOut.ts
/**
 * Adapter: wrap a QuorumProtocol as a FanOut for use with
 * RequestCoordinator. Lets callers compose:
 *   const coord = new RequestCoordinator({
 *     resolvePartition,
 *     fanOut: quorumFanOut(quorumProtocol),
 *   });
 */
export function quorumFanOut<TReq, TResp>(
  protocol: QuorumProtocol<TReq, TResp>,
): FanOut<TReq, TResp>;
```

### Implementation notes

- `execute(partition, req, consistency, timeoutMs)`:
  1. Verify `partition.replicationPolicy.kind === 'quorum'`; throw `UnsupportedConsistencyError` if not
  2. Pick the targets: `[partition.owner, ...partition.replicas]` — that's RF (replication factor)
  3. Compute the required ack count: R for reads, W for writes — but B2 doesn't know read vs write at this layer. Use the `consistency` level:
     - `'ONE'` → 1 ack
     - `'QUORUM'` → ⌈RF/2⌉ + 1 acks (strict majority)
     - `'ALL'` → all RF acks
     - `'LINEAR'` → reject (not supported by quorum)
  4. Fire `replicaOp(replica, req, signal)` to all targets in parallel
  5. Race: collect responses until `requiredAcks` reached
  6. On reaching threshold:
     - Aggregate via `aggregator.aggregate(responses)`
     - Return aggregated response
     - Continue waiting in background for remaining replicas; on failure, enqueue a hint via `handoff.enqueue(replica, req)` for retry when the replica is back ALIVE
  7. On timeout before threshold:
     - Throw `QuorumNotReachedError(required, received)`
     - Cancel in-flight via `signal`
     - Enqueue hints for failed replicas

- The hinted-handoff mechanism MUST use the existing `HintedHandoffQueue` — do NOT roll your own. The replica `req` is enqueued as a `Hint` with the replica's `nodeId` as `targetNodeId`.

- Metrics: `quorum.execute.total`, `quorum.execute.errors`, `quorum.execute.duration` (histogram, labels: `consistency`, `outcome`), `quorum.acks.received` (per-call gauge), `quorum.handoff.enqueued`.

### Aggregator semantics

The `ResponseAggregator<TResp>` is consumer-supplied. For reads: typically picks the response with the highest version (read-repair lives here). For writes: typically picks any successful response. The library does NOT impose a default — every consumer has different semantics.

Provide a small `firstWinsAggregator: ResponseAggregator<TResp>` reference impl in `quorum/types.ts` for tests and trivial cases.

## Test plan

### `QuorumProtocol.unit.test.ts`

Mock `replicaOp`, `aggregator`, `handoff`. Use a 5-replica partition (`{ kind: 'quorum', rf: 5, r: 3, w: 3 }`).

- Happy path: `consistency: 'QUORUM'`, all 5 respond — aggregator called with all 5 responses
- Threshold path: `consistency: 'QUORUM'`, only 3 respond before timeout — aggregator called with 3, returns
- 2 respond, threshold not met → `QuorumNotReachedError`
- `consistency: 'ONE'` returns after first response
- `consistency: 'ALL'` waits for all 5
- `consistency: 'LINEAR'` throws `UnsupportedConsistencyError`
- Timeout cancels in-flight via abort signal
- Failed replicas trigger `handoff.enqueue` with replica id and req payload
- Background: replicas that respond AFTER threshold do NOT cause re-aggregation — first aggregation wins

### Integration test
`quorum-with-handoff.integration.test.ts`:
- Real `HintedHandoffQueue` with `InMemoryQueueStore`
- 3 mock replicas where replica #2 is "down" (replicaOp throws)
- Run a quorum write at `'QUORUM'` (W=2) — succeeds with 2 of 3
- Verify the handoff queue has a hint for replica #2
- Mark replica #2 ALIVE; verify handoff drains and replicaOp is called for it

## Acceptance

- [ ] All listed unit tests pass
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] No filesystem code; in-memory `HintedHandoffQueue` only in tests
- [ ] `quorumFanOut` cleanly composes with `RequestCoordinator` from B1

## Out of scope

- Don't implement read-repair logic in the protocol — that's the aggregator's job (consumer-supplied)
- Don't implement vector-clock conflict resolution — same, consumer concern
- Don't implement gossip-based replica state — partition.replicas is the source of truth at this layer
- Don't bake in a partition-membership view that's distinct from `Partition<K>` — A1's record is authoritative

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase B2 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/B2-quorum-protocol.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (sections B2, A1, A4, B1 are LAW)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/B2-quorum-protocol.md (your brief)

You depend on A1+A4 and B1 (concurrent worktrees). Code against the
paper contracts; imports resolve at merge time. Use the existing
HintedHandoffQueue for fallback — do NOT roll your own.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
