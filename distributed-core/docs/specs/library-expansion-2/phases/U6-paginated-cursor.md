# U6 — Range scan with paginated cursor

## Goal

Extend `KVStore<K,V>` with `scanPaged` / `scanPagedReverse` that return chunked results plus an opaque cursor for resuming. Used by DynamoDB `LastEvaluatedKey` and Cassandra paging state.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U6 (LAW)
2. `src/persistence/kv/KVStore.ts` — the interface you're extending
3. `src/persistence/kv/MemoryKVStore.ts` — needs to implement the new methods

## Files to modify (NOT new files for the interface)
- `src/persistence/kv/KVStore.ts` — add `PaginatedKVStore<K,V>` interface, `PagedScanOptions`, `ScanCursor`, `PagedScanResult`
- `src/persistence/kv/MemoryKVStore.ts` — implement `PaginatedKVStore`
- `src/persistence/kv/index.ts` — re-export new types
- `test/unit/persistence/kv/MemoryKVStore.unit.test.ts` — add paginated-scan tests
- `test/unit/persistence/kv/KVStoreContract.unit.test.ts` — add paginated cases to the contract suite

### Public exports
Add to `src/index.ts`: `PaginatedKVStore`, `PagedScanOptions`, `ScanCursor`, `PagedScanResult`.

## Concrete signatures
Lift from `00-system-context.md` § U6 verbatim.

## Implementation notes

- `PaginatedKVStore<K,V>` extends `KVStore<K,V>` — existing scan/scanReverse stay.
- `scanPaged` returns up to `limit` entries. Always sets `nextCursor`:
  - If results saturated `limit` AND more keys exist within range → `nextCursor` is set
  - Else → `nextCursor: null`
- `ScanCursor.opaque` encoding for `MemoryKVStore`: base64-encoded JSON of `{ lastKey: K, direction: 'forward' | 'reverse' }`. Treat the JSON-encoded last key as opaque to consumers.
- Continuing from a cursor: resume just AFTER `lastKey` (exclusive) for forward scans; just BEFORE for reverse.
- `scanPagedReverse`: same shape, descending.
- A cursor for a key that no longer exists (deleted between calls): resume from the next key after where it would have been (use comparator).

## Test plan

Add to `MemoryKVStore.unit.test.ts`:
- 10 entries; `scanPaged({ limit: 3 })` returns 3 + cursor; next page returns 3 + cursor; … last page returns ≤3 + null cursor
- `scanPagedReverse` mirror
- Cursor for the very last key returns null cursor
- Bounded range + cursor: paging respects `lo`/`hi`
- Cursor for a deleted key: resumes from next valid key
- `limit: 0`: returns 0 entries + null cursor (degenerate)
- Empty store: returns 0 entries + null cursor

Add to `KVStoreContract.unit.test.ts`:
- A new section `paginatedScan` exercised by any `PaginatedKVStore` impl
- Same cases as above, parameterized

## Acceptance
- [ ] All listed unit tests pass (existing + new)
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks
- [ ] `MemoryKVStore` implements both `KVStore<K,V>` and `PaginatedKVStore<K,V>`
- [ ] **Existing `KVStore` tests stay green** — this is purely additive

## Out of scope
- Persistent cursor durability (cursor survives restarts) — defer; cursors are session-scoped
- Cursor signing / tamper-resistance — defer
- Reverse-cursor compatibility (forward cursor used for reverse scan) — explicitly NOT supported; throw if direction mismatches

## Dispatch context

```
Implement U6 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U6-paginated-cursor.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U6 is LAW)
2. docs/specs/library-expansion-2/phases/U6-paginated-cursor.md
3. src/persistence/kv/KVStore.ts (the interface you're extending)
4. src/persistence/kv/MemoryKVStore.ts (the impl you're extending)

Purely additive. Existing KVStore tests stay green.

Worktree is your absolute working dir. Don't expand scope.
```
