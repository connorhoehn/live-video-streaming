# Phase C5 — LSM compaction primitives

## Goal

Ship interfaces and a leveled-policy reference implementation for LSM-style compaction. The library does NOT ship an LSM tree — consumers bring storage. C5 is the seam: WHEN to compact (policy) and the SCHEDULER that drives it; HOW to compact lives in consumer storage.

## Why

Persistent KV backends (and especially Cassandra-likes) need leveled compaction. Without a primitive seam, every consumer reinvents the policy → executor handshake. C5 is exactly the contract that lets a consumer plug their RocksDB-style or LevelDB-style tree behind it.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract C5; depends on A2 lightly (`KeyRange<K>` is from A1, but C5 doesn't directly use A1's `Partition`)
2. `docs/specs/library-expansion/01-rationale.md`

## Paper-contract dependencies

- **A1** — `KeyRange<unknown>` (used inside `SegmentMeta`)

Code against the contracts in `00-system-context.md`.

## Files to create

### Source
- `src/persistence/kv/lsm/CompactionPolicy.ts` — `CompactionPolicy` interface, `CompactionState`, `SegmentMeta`, `LevelStats`, `CompactionTask`
- `src/persistence/kv/lsm/LeveledCompactionPolicy.ts` — leveled reference implementation
- `src/persistence/kv/lsm/CompactionScheduler.ts` — driver class
- `src/persistence/kv/lsm/index.ts` — barrel exports

### Tests
- `test/unit/persistence/kv/lsm/LeveledCompactionPolicy.unit.test.ts`
- `test/unit/persistence/kv/lsm/CompactionScheduler.unit.test.ts`

### Public exports
- Add to `src/index.ts`: `CompactionPolicy`, `LeveledCompactionPolicy`, `CompactionScheduler`, `CompactionState`, `SegmentMeta`, `LevelStats`, `CompactionTask`

## Concrete signatures

Lift the contract from `00-system-context.md` section C5 verbatim.

### `LeveledCompactionPolicy` algorithm

Mirrors LevelDB / RocksDB classic leveled:

- Level 0 contains overlapping segments (recent writes / flushes from memtables, in consumer-land). When level 0 has ≥ `level0FileLimit` segments, schedule a level 0 → level 1 compaction.
- Level k (k ≥ 1) target size = `levelSizeMultiplier^k * baseSize`. When level k is over target size, schedule a compaction picking the segment(s) at level k that overlap with input ranges at level k+1.
- Pick selection at level k for k ≥ 1: prefer the segment with the oldest `createdAtMs` (round-robin / fairness; library reference is "oldest first").
- The output level is k+1 (i.e., compaction is "merge level k segments overlapping a level k+1 region into level k+1").

Reference algorithm pseudocode:

```
plan(state):
  tasks = []
  for level in 0..maxLevels-1:
    if level == 0 and segments_in_level(0) >= level0FileLimit:
      input_ids = top N L0 segments (oldest first)
      overlapping_l1 = segments at L1 whose keyRange intersects input_ids' combined range
      tasks.push({ inputSegmentIds: input_ids ++ overlapping_l1, outputLevel: 1, priority: 0 })
    elif level >= 1 and bytes_at(level) > target_size(level):
      pick_seg = oldest segment at level
      overlapping_next = segments at level+1 overlapping pick_seg.keyRange
      tasks.push({ inputSegmentIds: [pick_seg, ...overlapping_next], outputLevel: level + 1, priority: level })
  return tasks sorted by priority asc
```

### `CompactionScheduler` design notes

- On each `intervalMs` tick:
  1. `state = readState()` — consumer's storage exposes current segments
  2. `tasks = policy.plan(state)`
  3. For each task in priority order:
     - `await execute(task)` — consumer's storage performs the compaction
     - Single-task-at-a-time: do NOT parallelize. Compaction is bandwidth-bound; serializing simplifies the consumer.
- `start()` schedules the first tick after `intervalMs`; `stop()` cancels and awaits any in-flight task
- Metrics: `lsm.compactions.total`, `lsm.compactions.errors`, `lsm.compaction.duration` (histogram, label: `outputLevel`)

## Test plan

### `LeveledCompactionPolicy.unit.test.ts`

Build `CompactionState` fixtures by hand:

- All levels empty: `plan` returns []
- L0 has 4 segments, `level0FileLimit: 4`: returns 1 task at outputLevel 1
- L0 has 3 segments, `level0FileLimit: 4`: returns []
- L1 has 5 segments totaling > target: returns 1 task at outputLevel 2 (oldest first)
- Cascading: L0 over limit AND L1 over target: returns 2 tasks, priority-ordered (L0→L1 first)
- Pick selection picks segment with oldest `createdAtMs`
- Overlap picking: L1 task's `inputSegmentIds` includes L2 segments whose keyRange overlaps the picked L1 segment's range

### `CompactionScheduler.unit.test.ts`
Mock `policy`, `readState`, `execute`.

- On tick, `readState` is called, `policy.plan` is called with the result, each task is `execute`d in order
- Empty plan: no execute calls
- `execute` throws: error metric incremented; subsequent tasks still executed (or NOT — pick a contract: either propagate or continue. **Spec: continue; log via metric.**)
- `stop()` after a tick has fired and execute is in flight: scheduler awaits the in-flight execute before resolving
- Idempotent start/stop

## Acceptance

- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] No actual LSM tree shipped — interface + policy + scheduler only
- [ ] No filesystem code in the library — `execute` is consumer-supplied

## Out of scope

- Don't ship an actual LSM tree (memtable, SSTable, file format, compression) — consumer concern
- Don't ship a tiered compaction policy alongside leveled — leveled is the reference, others are follow-ups
- Don't impose a key codec or comparator — `KeyRange<unknown>` deliberately doesn't constrain it
- Don't implement SSTable format — that's storage-side
- Don't add throttling / rate limiting on compaction work — consumer handles in `execute`

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase C5 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/C5-lsm-compaction.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (section C5 is LAW; lightly depends on A1)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/C5-lsm-compaction.md (your brief)

Interface + leveled reference policy + scheduler. NO actual LSM tree.
NO filesystem. The seam is `readState` + `execute`, both consumer-
supplied.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
