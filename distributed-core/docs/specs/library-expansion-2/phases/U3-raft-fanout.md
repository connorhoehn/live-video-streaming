# U3 — `raftFanOut` adapter

## Goal

Ship a sibling to `quorumFanOut` that lets `RequestCoordinator` (B1) compose with a `RaftGroup`. Closes the asymmetry where Quorum has the adapter but Raft consumers wire their own propose path.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U3 (LAW)
2. `src/cluster/quorum/quorumFanOut.ts` (the sibling primitive — mirror its shape)
3. `src/cluster/raft/multi/RaftGroup.ts` (the propose target)
4. `src/cluster/coordinator/RequestCoordinator.ts` (the consumer)

## Files to create

### Source
- `src/cluster/raft/multi/raftFanOut.ts` — the function

### Tests
- `test/unit/cluster/raft/multi/raftFanOut.unit.test.ts`

### Public exports
Add to `src/index.ts` (under the multi-Raft section): `raftFanOut`, `RaftFanOutOptions`.

## Concrete signature
Lift from `00-system-context.md` § U3 verbatim.

## Implementation notes

- Returns a `FanOut<TReq, TResp>` closure.
- The closure ignores the `partition` argument from `RequestCoordinator` (the `RaftGroup` is already scoped to a single partition). It validates the partition's `replicationPolicy.kind === 'raft'` defensively, but the actual fan-out is just `group.propose(commandFromReq(req))`.
- For `consistency === 'LINEAR'`: route to `group.propose` (Raft's strong-consistency path).
- For `consistency === 'ONE'` or `'QUORUM'`: also `group.propose` (Raft commits via majority anyway; ONE/QUORUM are advisory at this layer for symmetry with `quorumFanOut`'s API).
- For `consistency === 'ALL'`: throw `UnsupportedConsistencyError` (Raft doesn't model "every replica acks" distinctly from majority).
- Metrics: `raft.fanout.total`, `raft.fanout.errors`, `raft.fanout.duration` (histogram).
- Honor the `signal` from `FanOut` — propagate to a timeout on the propose call.

## Test plan

### `raftFanOut.unit.test.ts`
Mock `RaftGroup` (or use a test fixture).
- Happy path: `commandFromReq` is called, `group.propose` is called, `resultFromResp` translates response
- `consistency: 'LINEAR'` works
- `consistency: 'ONE'` / `'QUORUM'` work (delegate to propose)
- `consistency: 'ALL'` throws `UnsupportedConsistencyError`
- Abort signal propagates: when coordinator aborts, propose is interrupted
- Metrics emitted on success and error
- Composes with `RequestCoordinator`: full chain (resolve → coordinate → raftFanOut → mocked group.propose)

## Acceptance
- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks
- [ ] `quorumFanOut` and `raftFanOut` have symmetric signatures (review side-by-side)

## Out of scope
- Read-index optimization — RaftGroup already supports this; the adapter is just a thin shim
- Linearizable read short-circuit — leave to consumer

## Dispatch context

```
Implement U3 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U3-raft-fanout.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U3 is LAW)
2. docs/specs/library-expansion-2/phases/U3-raft-fanout.md
3. src/cluster/quorum/quorumFanOut.ts (the sibling — mirror its shape)
4. src/cluster/raft/multi/RaftGroup.ts (the target)

Tiny file, well-bounded. Mirror quorumFanOut's signature shape.

Worktree is your absolute working dir. Don't expand scope.
```
