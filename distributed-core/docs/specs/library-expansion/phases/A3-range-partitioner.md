# Phase A3 — `RangePartitioner` + scan iterator

## Goal

Ship a sibling to `ConsistentHashRing` that partitions an ordered key domain into contiguous ranges. Supports split/merge and ordered iteration across partitions.

## Why

`ConsistentHashRing` is hash-only. Range partitioning is needed for:
- Ordered scans across partitions (DynamoDB sort keys, Cassandra clustering)
- Split/merge as a partition grows or shrinks
- FIFO queues with global ordering

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract section A3, also A1 (Partition is a dependency)
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/routing/ConsistentHashRing.ts` — sibling primitive; mirror its file layout and exports
4. **A1's `Partition<K>` and `PartitionMap<K>`** — `RangePartitioner` consumes these

## Paper-contract dependency on A1

A3 needs `Partition<K>`, `PartitionId`, `NodeId`, `KeyRange<K>`, `ReplicationPolicy`, `PartitionMap<K>` from A1.

A1 is being implemented concurrently in another worktree. **Code against the contract in `00-system-context.md` section A1**. Stub the imports if necessary; the merge wave resolves the actual file paths. Do not duplicate A1's types in your worktree.

## Files to create

### Source
- `src/routing/RangePartitioner.ts` — class + scan iterators
- `src/routing/index.ts` — add `RangePartitioner` export (preserve existing exports)

### Tests
- `test/unit/routing/RangePartitioner.unit.test.ts`

### Public exports
- Add to `src/index.ts`: `RangePartitioner`

## Concrete signatures

Lift the contract from `00-system-context.md` section A3 verbatim. Do not change.

### Implementation notes

- Internal storage: an array of `Partition<K>` records sorted by `keyRange.lo` (nulls first), with a `Map<PartitionId, number>` for O(1) lookup of array position.
- Use the caller-supplied `compare` for all key comparisons.
- `partitionForKey` is a binary search.
- `split(partitionId, splitKey)`:
  - Locates the partition; throws if `splitKey` is outside its range
  - Produces two new `Partition<K>` records with fresh ids (`{originalId}-l`, `{originalId}-r` is fine for the reference; spec doesn't prescribe ids — caller can override via opts in a future iteration)
  - The split key becomes the `hi` of the left (exclusive) and `lo` of the right (inclusive)
  - Preserves owner, replicas, and replication policy on both sides
  - Bumps `version` on each new partition (set to old.version + 1)
  - Updates the partitioner's internal array atomically
- `merge(leftId, rightId)`:
  - Throws if not adjacent (right.keyRange.lo !== left.keyRange.hi by comparator)
  - Throws if owner / replicas / policy differ — the library does NOT auto-reconcile during merge; surface the mismatch to the caller
  - Produces a single new partition with `lo = left.lo`, `hi = right.hi`, version = max(versions) + 1
- `iterate(opts?)` and `iterateReverse(opts?)`:
  - Walk partitions in order, skipping any whose key range doesn't overlap `[opts.lo, opts.hi]`
  - Return synchronous `IterableIterator<Partition<K>>` (NOT async — partition lookup is local)
- `snapshot()`:
  - Returns a frozen `InMemoryPartitionMap<K>` populated with the current partitions
  - Snapshot's `version` is the partitioner's internal monotonic counter

## Test plan

### `RangePartitioner.unit.test.ts`

Build a 4-partition setup over numbers (`compare = (a, b) => a - b`):
- `[null, 100)`, `[100, 200)`, `[200, 300)`, `[300, null)`

**`partitionForKey`:**
- key in interior → matching partition
- key at lower bound → that partition (inclusive)
- key at upper bound → next partition (hi is exclusive)
- key in `[null, ...)` → first partition
- key in `[..., null)` → last partition

**`split`:**
- Split `[100, 200)` at 150 → `[100, 150)` and `[150, 200)`
- Split key at boundary throws
- Split key outside range throws
- Resulting partitions have version = old + 1
- Versions increment, owner/replicas preserved

**`merge`:**
- Merge `[100, 150)` and `[150, 200)` → `[100, 200)`
- Adjacent check fails for non-adjacent partitions
- Mismatched owner throws (do not auto-reconcile)

**`iterate`:**
- No bounds → all 4 partitions in order
- `lo: 150, hi: 250` → `[100, 200)` and `[200, 300)`
- `iterateReverse` yields in descending order

**`snapshot`:**
- Returns a `PartitionMap<K>` whose `partitionForKey` agrees with the partitioner's
- `snapshot.version` is monotonic across mutations

### Type-level tests
- `RangePartitioner<string>` with a string comparator
- `RangePartitioner<{ ts: number }>` with a structural comparator

## Acceptance

- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] No changes to `ConsistentHashRing` — A3 is a sibling, not a refactor
- [ ] No application-shaped code (no DynamoDB-style sort-key parsing, no FIFO queue logic)
- [ ] Imports A1 types from `src/cluster/partition` (or stubbed locally if A1 hasn't merged yet — flag in your final report)

## Out of scope

- Don't migrate any consumer to use `RangePartitioner` — that's follow-up work
- Don't add range-aware placement strategies — A3 is a partitioner, placement is `PlacementStrategy`
- Don't ship a hash↔range adapter
- Don't bake in a default key codec (e.g., `Buffer` ordering, lexicographic strings) — comparator is caller-supplied

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase A3 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/A3-range-partitioner.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (section A3 is LAW; depends on section A1)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/A3-range-partitioner.md (your brief)

You depend on A1 (Partition<K>, PartitionMap<K>) which is being built
concurrently in another worktree. Code against the paper contract in
00-system-context.md section A1; do NOT duplicate A1's types. If A1
hasn't merged yet, your imports will resolve at merge time.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
