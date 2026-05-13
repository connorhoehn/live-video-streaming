# U7 — Tiered + time-window compaction policies

## Goal

Ship two sibling implementations of `CompactionPolicy` (from C5): `SizeTieredCompactionPolicy` (Cassandra STCS) and `TimeWindowCompactionPolicy` (Cassandra TWCS).

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U7 (LAW)
2. `src/persistence/kv/lsm/CompactionPolicy.ts` — interface to implement
3. `src/persistence/kv/lsm/LeveledCompactionPolicy.ts` — sibling reference; mirror file/test layout

## Files to create

### Source
- `src/persistence/kv/lsm/SizeTieredCompactionPolicy.ts`
- `src/persistence/kv/lsm/TimeWindowCompactionPolicy.ts`
- `src/persistence/kv/lsm/index.ts` — add exports

### Tests
- `test/unit/persistence/kv/lsm/SizeTieredCompactionPolicy.unit.test.ts`
- `test/unit/persistence/kv/lsm/TimeWindowCompactionPolicy.unit.test.ts`

### Public exports
Add to `src/index.ts`: `SizeTieredCompactionPolicy`, `TimeWindowCompactionPolicy`, plus their `*Options` types.

## Concrete signatures
Lift from `00-system-context.md` § U7 verbatim.

## Implementation notes

### `SizeTieredCompactionPolicy` (STCS)

Algorithm (mirrors Cassandra):
1. Sort segments by size.
2. Group into "buckets" of similar size — segments within `similarSizeTolerance` of the bucket's average belong to the same bucket.
3. Buckets with fewer than `bucketLow` segments: skip.
4. Buckets with `>= bucketLow` segments: schedule a compaction merging all segments in the bucket. Output level is `inputLevel + 1` for any segment, but STCS conventionally uses level 0 only — follow that convention.
5. Buckets with `>= bucketHigh` segments: priority 0 (urgent).
6. Otherwise priority based on bucket size (smaller buckets first to keep them small).

### `TimeWindowCompactionPolicy` (TWCS)

Algorithm:
1. Group segments by time window: `windowKey = floor(createdAtMs / windowMs)`.
2. For the CURRENT window (windowKey == latest): apply `withinWindowPolicy` (default: `LeveledCompactionPolicy` or no compaction).
3. For older windows: schedule a single compaction per window that merges ALL segments in that window into one segment (then leave alone — windows are immutable post-compaction).
4. Skip windows with only 1 segment.

The output level convention for TWCS is generally "all segments stay at level 0" — Cassandra doesn't level TWCS output. Pick this convention.

## Test plan

### `SizeTieredCompactionPolicy.unit.test.ts`
Build `CompactionState` fixtures by hand:
- 2 segments at level 0, both ~10MB: 1 bucket of 2 — below `bucketLow=4` → no task
- 4 segments at L0, all similar size: 1 task merging all 4
- 8 small + 4 large at L0: 2 buckets, 2 tasks (small-bucket first)
- 32 segments in a bucket (>= bucketHigh): priority 0
- Mixed sizes outside tolerance: 1 task per bucket of similar size
- Empty state: empty plan

### `TimeWindowCompactionPolicy.unit.test.ts`
- 3 segments in current window: applies `withinWindowPolicy` (default: no compaction)
- 5 segments in an OLDER window: 1 task merging all 5
- 1 segment in an old window: skipped
- Multiple old windows: 1 task per window
- Custom `withinWindowPolicy` (mock): called with the current window's segments

## Acceptance
- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks
- [ ] Existing C5 (Leveled) tests stay green
- [ ] No actual LSM tree shipped — pure policy

## Out of scope
- Date-tiered (DTCS) — superseded by TWCS in Cassandra; skip
- Adaptive policies (auto-switch based on workload) — defer
- Compression / format choices — out of scope (storage concern)

## Dispatch context

```
Implement U7 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U7-compaction-variants.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U7 is LAW)
2. docs/specs/library-expansion-2/phases/U7-compaction-variants.md
3. src/persistence/kv/lsm/LeveledCompactionPolicy.ts (sibling reference)
4. src/persistence/kv/lsm/CompactionPolicy.ts (interface)

Two sibling policies. Mirror Leveled's file layout and test pattern.

Worktree is your absolute working dir. Don't expand scope.
```
