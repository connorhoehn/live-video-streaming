# Phase B3 + C2 — `ChangeFeed<K,V>` and secondary-index hook

## Goal

Ship a per-partition append-only mutation log that consumers tail with a cursor, plus a small `SecondaryIndexHook` interface that consumers implement to receive sync notifications on partition writes.

## Why bundle B3 and C2

C2 is a single small interface (`SecondaryIndexHook<K,V>`) whose only job is to receive `Mutation<K,V>` records — exactly what `ChangeFeed.publish` produces. Bundling avoids the mistake of shipping the secondary-index hook with mutation types that don't match the change-feed's mutation types.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contracts B3 and C2; depends on A1
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/messaging/EventBus.ts` — referenced for cursor / dedup conventions; do NOT couple to it
4. `src/persistence/wal/` — durable append-log primitives; consumers wire change feeds to WAL or RaftLog themselves; library ships in-memory only

## Paper-contract dependencies

- **A1** — `Partition<K>`, `PartitionId`

Code against the contract in `00-system-context.md`.

## Files to create

### Source
- `src/cluster/changefeed/ChangeFeed.ts` — interface + `Mutation<K,V>`, `Cursor`, `MutationWithCursor<K,V>`
- `src/cluster/changefeed/InMemoryChangeFeed.ts` — bounded ring-buffer reference impl
- `src/cluster/changefeed/SecondaryIndexHook.ts` — interface only, no impl
- `src/cluster/changefeed/index.ts` — barrel exports

### Tests
- `test/unit/cluster/changefeed/InMemoryChangeFeed.unit.test.ts`
- `test/unit/cluster/changefeed/ChangeFeedContract.unit.test.ts` — contract suite for consumer-supplied impls

### Public exports
- Add to `src/index.ts`: `ChangeFeed`, `Mutation`, `Cursor`, `MutationWithCursor`, `InMemoryChangeFeed`, `SecondaryIndexHook`

## Concrete signatures

Lift the contracts from `00-system-context.md` sections B3 and C2 verbatim.

### `InMemoryChangeFeed` design notes

- Bounded ring buffer (`opts.capacity`, default 10_000 mutations)
- When full, oldest mutations are dropped — this is the LOSSY contract; consumers with durability requirements wire their own non-lossy impl
- Cursor encoding: monotonic per-feed sequence number serialized as a string (`'42'`, `'1024'`)
- `subscribe(cursor)` semantics:
  - `cursor === null` → start from the oldest mutation currently in the buffer
  - Cursor for a mutation that's been evicted → throw `CursorEvictedError` (consumer must reset)
  - Otherwise → resume from cursor, yield each subsequent mutation as it arrives
  - Multiple concurrent subscribers each get their own iterator state
- `publish(mutation)` is synchronous — called from inside a Raft apply / KVStore write path; MUST NOT throw on backpressure (drop oldest instead)
- `start`/`stop` are no-ops for the in-memory impl

### `SecondaryIndexHook` semantics

The hook is the simplest possible interface: one synchronous method `onMutation(m)`. The library does NOT ship any index types — consumers implement their own indexes (lookup tables, inverted indexes, geohash trees) and register the hook with whatever runs the apply loop.

Library ships only the interface. Consumers wire it: typically they hold a registry of hooks and call each one inside their `applyCommand`.

```ts
// Example consumer wiring (NOT shipped in the library; for docs only):
class MyStateMachine extends RaftStateMachineBase<MyCmd, void> {
  private hooks: SecondaryIndexHook<string, MyValue>[] = [];

  protected applyCommand(cmd: MyCmd): void {
    const previousValue = this.kv.get(cmd.key);
    this.kv.set(cmd.key, cmd.value);
    const m: Mutation<string, MyValue> = {
      type: 'put',
      key: cmd.key,
      value: cmd.value,
      previousValue,
      timestamp: Date.now(),
    };
    for (const hook of this.hooks) hook.onMutation(m);
    this.changeFeed.publish(m);
  }
}
```

## Test plan

### `InMemoryChangeFeed.unit.test.ts`
- `publish` then `subscribe(null)` yields the published mutation
- Multiple publishes preserve order in subscribe
- Subscribe with cursor resumes from after that cursor
- Concurrent subscribers each receive all subsequent mutations
- Capacity overflow drops oldest; new subscribe(null) starts from new oldest
- Cursor for evicted mutation throws `CursorEvictedError`
- Subscriber cancellation: returning early from the for-await loop does not block the publisher
- `start`/`stop` no-op (idempotent)

### `ChangeFeedContract.unit.test.ts`
Parameterized contract suite usable by external impls:
- Append-then-tail
- Cursor resumption
- Concurrent subscribers
- (Skip the eviction test for impls that claim non-lossy contract)

## Acceptance

- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks; both `K` and `V` flow through
- [ ] No filesystem / WAL coupling; in-memory only
- [ ] `SecondaryIndexHook` is interface-only; no impl

## Out of scope

- Don't ship a durable change feed (WAL-backed) — that's a consumer add-on
- Don't ship secondary index types (lookup tables, inverted indexes) — that's app-layer
- Don't integrate with Raft apply loops — consumers wire it
- Don't add filtering / projection — the feed is raw mutations; consumers filter

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase B3+C2 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/B3-C2-change-feed.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (sections B3, C2 are LAW; depends on A1)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/B3-C2-change-feed.md (your brief)

You depend on A1 (concurrent worktree). Interface + in-memory ref only.
LOSSY ring buffer is the contract — consumers bring durability.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
