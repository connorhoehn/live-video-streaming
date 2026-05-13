# Phase B1 — `RequestCoordinator`

## Goal

Ship a generic coordinator pattern: receive a request → resolve the partition → fan out to replicas → aggregate per consistency level.

The coordinator does NOT implement a specific protocol. Raft, Quorum (B2), and any future user protocol plug into the coordinator via the `FanOut` callback.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract section B1; depends on A1, A4
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/cluster/raft/multi/MultiRaftCoordinator.ts` — example of how Raft already coordinates per-group; understand the existing pattern
4. `src/messaging/peer/PeerMessaging.ts` — fan-out is conceptually similar; reference for retry/backoff/dedup conventions
5. `src/monitoring/metrics/MetricsRegistry.ts` — for metrics integration

## Paper-contract dependencies

- **A1** — `Partition<K>`, `PartitionId`, `NodeId`
- **A4** — `ConsistencyLevel`, `ConsistencyAware`

Code against the contracts in `00-system-context.md`. A1 and A4 are bundled into a single concurrent worktree (Phase A1+A4). Imports may resolve at merge time.

## Files to create

### Source
- `src/cluster/coordinator/RequestCoordinator.ts` — class + types
- `src/cluster/coordinator/types.ts` — `CoordinateOptions`, `FanOut`, supporting error types
- `src/cluster/coordinator/index.ts` — barrel exports

### Tests
- `test/unit/cluster/coordinator/RequestCoordinator.unit.test.ts`
- `test/integration/cluster/coordinator/coordinator-with-mock-fanout.integration.test.ts`

### Public exports
- Add to `src/index.ts`: `RequestCoordinator`, `CoordinateOptions`, `FanOut`

## Concrete signatures

Lift the contract from `00-system-context.md` section B1 verbatim. Do not change.

### Implementation notes

- `RequestCoordinator<TReq, TResp>` is a small class — internally it's basically:
  1. Call `resolvePartition(req)` → get partition
  2. Validate consistency level against partition's replication policy (e.g., `'LINEAR'` only on raft policies; throw `UnsupportedConsistencyError` otherwise)
  3. Wire an `AbortController` with `timeoutMs`
  4. Call `fanOut(partition, consistency, req, signal)`
  5. Emit metrics: `coordinator.requests.total`, `coordinator.requests.errors`, `coordinator.request.duration` (histogram)
  6. Return the response
- The coordinator does NOT manage replicas, RPC, or aggregation — those are the `FanOut` author's job.
- Metrics labels: `consistency`, `partitionId`, `outcome` ∈ `{success, timeout, error, unsupported_consistency}`.
- Errors:
  - `UnsupportedConsistencyError` (re-export from A4) when policy/level mismatch
  - `CoordinatorTimeoutError` when `timeoutMs` elapses (wraps the underlying abort)
  - All other errors propagate from the `FanOut`

### Consistency level → replication policy validation

```ts
function validateConsistency(
  policy: ReplicationPolicy,
  level: ConsistencyLevel,
): void {
  if (policy.kind === 'raft') {
    // Raft supports ONE / QUORUM / LINEAR (LINEAR via read-index)
    if (level === 'ALL') throw new UnsupportedConsistencyError(level, 'raft');
  } else if (policy.kind === 'quorum') {
    if (level === 'LINEAR') throw new UnsupportedConsistencyError(level, 'quorum');
  } else if (policy.kind === 'single') {
    // Single-replica partitions: any level resolves to the single replica
  }
}
```

This validation is a coordinator-side defense. The actual quorum or Raft impl will also enforce it, but failing fast at the coordinator is friendlier.

## Test plan

### `RequestCoordinator.unit.test.ts`

Mock `resolvePartition`, `fanOut`, `metrics`. Build a coordinator and exercise:

- Happy path: returns the fanned-out response
- `timeoutMs` honored: `AbortSignal` aborts the `fanOut` call after timeout
- `CoordinatorTimeoutError` thrown on timeout
- Consistency validation: raft policy + LINEAR ok, raft policy + ALL throws `UnsupportedConsistencyError`
- Quorum policy + LINEAR throws
- Metrics emitted for success, error, timeout
- `resolvePartition` returning null partition throws (define a `PartitionNotFoundError` for this)

### Integration test
`coordinator-with-mock-fanout.integration.test.ts`:
- 3 mock replicas, a `FanOut` impl that calls each and waits for N responses
- Coordinator + mock fan-out: full request lifecycle
- Validates abort signal propagation: when coordinator times out, all in-flight replica calls receive abort

## Acceptance

- [ ] All listed unit tests pass
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks; `TReq`/`TResp` flow cleanly
- [ ] No protocol-specific logic — coordinator is purely the orchestration shell
- [ ] No state — coordinator is stateless except for metric accumulators

## Out of scope

- Don't implement quorum semantics — that's B2
- Don't wire into existing Raft code — Raft already has its own coordination internally; B1 is the new generic seam, not a Raft refactor
- Don't ship a default fan-out implementation — every consumer brings its own
- Don't add caching, retry, or circuit breakers — those are higher-level concerns

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase B1 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/B1-request-coordinator.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (section B1 is LAW; depends on A1, A4)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/B1-request-coordinator.md (your brief)

You depend on A1+A4 which is being built concurrently. Code against
the paper contract; imports resolve at merge time.

This is a stateless orchestration shell — small file, well-contained.
Don't try to subsume Raft's existing coordination; that path is mature
and not in scope.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
