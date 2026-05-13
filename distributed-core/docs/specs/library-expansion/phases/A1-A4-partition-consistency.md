# Phase A1+A4 — `Partition<K>` and `ConsistencyLevel`

## Goal

Ship two foundational types that every other Phase A/B/C item consumes:

1. **`Partition<K>`** — first-class descriptor for a unit of placement, replication, and consensus
2. **`ConsistencyLevel`** — tunable read/write consistency enum + capability advertisement

These are pure type definitions plus a few minimal classes (the in-memory `PartitionMap`). No protocols, no application-shaped code.

## Why these go together

A4 is small (~200 LOC of enum + capability interface + error type) and is consumed by every protocol that A1's partition descriptor enables. Bundling them in one agent keeps the foundational types coherent and avoids a multi-PR ping-pong on shared imports.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper interface contracts (sections A1, A4)
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/cluster/raft/multi/MultiRaftCoordinator.ts` — current Raft-group partitioning model
4. `src/routing/ResourceRouter.ts` — current resource-ownership model
5. `src/routing/ConsistentHashRing.ts` — hash partitioning context
6. `src/cluster/topology/ZoneTopology.ts` — multi-AZ zone model

## Files to create

### Types
- `src/cluster/partition/types.ts` — `PartitionId`, `NodeId`, `KeyRange`, `ReplicationPolicy`
- `src/cluster/partition/Partition.ts` — `Partition<K>` interface + `MutablePartition` builder helper
- `src/cluster/partition/PartitionMap.ts` — `PartitionMap<K>` interface + `InMemoryPartitionMap` reference impl
- `src/cluster/partition/index.ts` — barrel exports

### Consistency
- `src/cluster/consistency/types.ts` — `ConsistencyLevel`, `ConsistencyAware`
- `src/cluster/consistency/UnsupportedConsistencyError.ts`
- `src/cluster/consistency/index.ts` — barrel exports

### Tests
- `test/unit/cluster/partition/Partition.unit.test.ts`
- `test/unit/cluster/partition/InMemoryPartitionMap.unit.test.ts`
- `test/unit/cluster/consistency/ConsistencyLevel.unit.test.ts`

### Public exports
- Add to `src/index.ts`: `Partition`, `PartitionMap`, `InMemoryPartitionMap`, `KeyRange`, `ReplicationPolicy`, `ConsistencyLevel`, `ConsistencyAware`, `UnsupportedConsistencyError`

## Concrete signatures

Lift the contracts from `00-system-context.md` sections A1 and A4 verbatim. Do not change any signature without surfacing it back to the rollout owner.

### `InMemoryPartitionMap` reference impl

```ts
// src/cluster/partition/PartitionMap.ts
export class InMemoryPartitionMap<K> implements PartitionMap<K> {
  constructor(opts: {
    compare: (a: K, b: K) => number;
    partitions?: readonly Partition<K>[];
  });

  list(): readonly Partition<K>[]; // sorted by keyRange.lo
  partitionForKey(key: K): Partition<K> | null;
  byId(id: PartitionId): Partition<K> | null;
  get version(): number;

  /**
   * NOT on the PartitionMap interface — these are mutation hooks for
   * implementations that own the map. Routing layers consume the
   * read-only PartitionMap interface and never call these.
   */
  upsert(p: Partition<K>): void;
  remove(id: PartitionId): void;
}
```

### `MutablePartition` helper

```ts
// src/cluster/partition/Partition.ts
/**
 * Builder for partition records. Partitions themselves are immutable
 * snapshots; callers that need to evolve a partition construct a new
 * record via this builder. Useful in tests and in routing layers that
 * own the partition map.
 */
export function makePartition<K>(p: {
  id: PartitionId;
  keyRange: KeyRange<K>;
  owner: NodeId;
  replicas?: readonly NodeId[];
  replicationPolicy: ReplicationPolicy;
  version?: number;
}): Partition<K>;
```

## Test plan

### `Partition.unit.test.ts`
- `makePartition` produces a frozen, deeply-equal record
- Default `replicas: []` and `version: 0` when omitted
- `KeyRange` with both bounds null is the universal range
- Mutating the input options after construction does NOT affect the partition

### `InMemoryPartitionMap.unit.test.ts`
- `list()` returns partitions sorted by `keyRange.lo`, with nulls first
- `partitionForKey` finds the right partition for keys in the interior, at boundaries, and outside any range (returns null)
- `byId` finds the right partition; returns null for unknown ids
- `version` bumps on `upsert`, on `remove`, but not on idempotent upsert (same record reinserted)
- Round-trip: build a 5-partition map; spot-check `partitionForKey` on each region

### `ConsistencyLevel.unit.test.ts`
- `UnsupportedConsistencyError` carries the level and protocol name
- A trivial `ConsistencyAware` impl with `supportedLevels: ['ONE', 'QUORUM']` rejects `'LINEAR'`

### Type-level tests
- `Partition<string>.keyRange.lo` is `string | null`
- `PartitionMap<number>.partitionForKey(42)` returns `Partition<number> | null`
- (These are smoke checks; the test file imports the types and uses them so `tsc --noEmit` exercises them)

## Acceptance

- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks; type parameters propagate
- [ ] No changes to `MultiRaftCoordinator`, `ResourceRouter`, `ConsistentHashRing` — Phase A1 is type-only; consuming-layer changes come in later phases
- [ ] Contracts in `00-system-context.md` sections A1/A4 implemented exactly as written
- [ ] All existing tests pass without modification

## Out of scope

- Don't migrate `MultiRaftCoordinator` to declare its groups as `Partition`s — that's a follow-up after this lands
- Don't migrate `ResourceRouter` to use `Partition` — same, follow-up
- Don't ship a range partitioner here — that's A3
- Don't ship a hash partitioner adapter — that's a different follow-up
- Don't add a `Partition` field to wire-serialized types — none of the wire formats need this yet

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase A1+A4 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/A1-A4-partition-consistency.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (sections A1, A4 are LAW)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/A1-A4-partition-consistency.md (your brief)

This is a type-only foundational phase. No protocol changes. No
consumer migration. Ship the types, the in-memory PartitionMap, and
the unit tests; that's it.

Your worktree is the absolute working directory. Do NOT write to the
main repo path. Verify with `pwd` before any write.

Don't expand scope. Surface unstated dependencies.
```
