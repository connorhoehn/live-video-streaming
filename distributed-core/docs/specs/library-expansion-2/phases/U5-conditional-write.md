# U5 — Conditional write / CAS protocol

## Goal

Ship a generic compare-and-swap protocol with a versioned reference impl. Used by DynamoDB-style ConditionExpression and Cassandra LWT.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U5 (LAW)
2. `src/persistence/kv/KVStore.ts` — versioned wrap goes on top of this
3. `src/cluster/coordinator/RequestCoordinator.ts` — for distributed CAS, composes with a fan-out

## Files to create

### Source
- `src/cluster/conditional/ConditionalProtocol.ts` — interface + `CASResult<V>`
- `src/cluster/conditional/VersionedKVStoreCAS.ts` — reference impl
- `src/cluster/conditional/index.ts` — barrel

### Tests
- `test/unit/cluster/conditional/VersionedKVStoreCAS.unit.test.ts`
- `test/integration/cluster/conditional/cas-with-coordinator.integration.test.ts`

### Public exports
Add to `src/index.ts`: `ConditionalProtocol`, `VersionedKVStoreCAS`, `CASResult`.

## Concrete signatures
Lift from `00-system-context.md` § U5 verbatim.

## Implementation notes

- `VersionedKVStoreCAS<K,V>`:
  - Wraps a `KVStore<K, { value: V; version: number }>`. The store's value type is intentionally not `V` directly — it's `{value, version}` so version travels with the value.
  - `cas(key, expected, next)`:
    - Read current. If absent: current is `undefined`, currentVersion is 0.
    - If `expected === undefined && current !== undefined`: aborted/mismatch.
    - If `expected !== undefined && current === undefined`: aborted/mismatch.
    - If both defined: compare via `valueEquals` (default: deep structural).
    - On match: write `{ value: next, version: currentVersion + 1 }`. Return `committed`.
    - On mismatch: return `aborted` with current.
  - `casVersion(key, expectedVersion, next)`:
    - Read current. currentVersion = current?.version ?? 0.
    - If `currentVersion !== expectedVersion`: aborted/mismatch.
    - Else: write with `version: currentVersion + 1`. Return `committed`.
  - Default `valueEquals`: canonical-JSON equality (mirrors `MemoryKVStore`'s checksum approach).
  - Concurrency: this impl is NOT cluster-distributed by itself. JS event loop serializes per-instance. Distributed CAS = compose with `RequestCoordinator` + Raft/Quorum.

## Test plan

### Unit (`VersionedKVStoreCAS.unit.test.ts`)
- CAS on absent key with expected=undefined → committed; current is undefined; new version 1
- CAS on absent key with expected=defined → aborted/mismatch
- CAS on present key matching expected → committed; version incremented
- CAS on present key mismatching expected → aborted; returns current value + version
- `casVersion` with matching version → committed
- `casVersion` with stale version → aborted
- Custom `valueEquals` (e.g., case-insensitive string compare) honored
- Sequential CASes: 100 ops in tight loop converge to expected version count

### Integration (`cas-with-coordinator.integration.test.ts`)
- 3-replica setup using B2's `QuorumProtocol`
- CAS via coordinator + quorumFanOut: succeeds when majority acks
- Concurrent CAS attempts on same key: at most one succeeds; others abort with current

## Acceptance
- [ ] All listed unit tests pass
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks

## Out of scope
- Multi-key CAS — that's C4 transactions
- Optimistic locking with timestamps (HLC-based) — defer
- Conditional expression DSL parser — application territory

## Dispatch context

```
Implement U5 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U5-conditional-write.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U5 is LAW)
2. docs/specs/library-expansion-2/phases/U5-conditional-write.md

Single-key CAS only. Multi-key tx is out of scope (C4 covers that).

Worktree is your absolute working dir. Don't expand scope.
```
