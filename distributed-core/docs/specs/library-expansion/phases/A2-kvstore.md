# Phase A2 — `KVStore<K,V>` interface + `MemoryKVStore` reference

## Goal

Ship a per-partition keyed storage interface mirroring the existing `QueueStore` shape, plus an in-memory reference implementation. The library does NOT ship a filesystem default — consumers bring backends.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract section A2
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/messaging/handoff/QueueStore.ts` — the pattern to mirror
4. `src/messaging/handoff/InMemoryQueueStore.ts` — reference-impl shape

## Files to create

### Source
- `src/persistence/kv/KVStore.ts` — `KVStore<K,V>` interface, `ScanOptions`, `KVEntry`, `KVSnapshot`, `KVStoreFactory`
- `src/persistence/kv/MemoryKVStore.ts` — in-memory ordered-map reference impl
- `src/persistence/kv/index.ts` — barrel exports

### Tests
- `test/unit/persistence/kv/MemoryKVStore.unit.test.ts`
- `test/unit/persistence/kv/KVStoreContract.unit.test.ts` — contract suite usable by consumer-supplied impls

### Public exports
- Add to `src/index.ts`: `KVStore`, `MemoryKVStore`, `KVEntry`, `ScanOptions`, `KVSnapshot`, `KVStoreFactory`

## Concrete signatures

Lift the contract from `00-system-context.md` section A2 verbatim. Do not change any signature without surfacing back.

### `MemoryKVStore` design notes

- Backed by an array kept sorted by key, with a `Map<K, V>` for O(1) point lookups; OR backed by a balanced BST library if one is already a dep — check `package.json` first. If neither is convenient, an array + binary search is acceptable for the reference impl.
- Comparator: caller-supplied `compare: (a: K, b: K) => number` on construction. Mirrors `RangePartitioner`'s comparator pattern.
- `scan` and `scanReverse` MUST be lazy async iterables — yield entries one at a time, don't materialize the whole range up-front.
- `snapshot()` returns a snapshot with a deterministic SHA-256 checksum over `JSON.stringify` of the canonical key-sorted entries. Use the existing canonicalization helper in `src/serialization/SerializationEnvelope.ts` if it covers this; otherwise inline a small canonicalizer.
- `restore()` replaces contents atomically — store-internal map is rebuilt before the previous one is dropped.
- `get`/`put`/`delete`/`size` are synchronous internally but the interface methods return Promises (matches `QueueStore`).

## Contract test suite

`KVStoreContract.unit.test.ts` is a parameterized test that exercises any `KVStore<K,V>` impl against the spec. The library's `MemoryKVStore` must pass it; consumer-supplied impls can import this file and run it against their own impl.

```ts
// test/unit/persistence/kv/KVStoreContract.unit.test.ts
export function runKVStoreContractTests<K, V>(
  name: string,
  factory: () => Promise<KVStore<K, V>>,
  fixtures: { keys: readonly K[]; values: readonly V[]; compare: (a: K, b: K) => number },
): void {
  describe(`KVStore contract: ${name}`, () => {
    // 1. put/get round-trip
    // 2. delete removes
    // 3. delete absent is no-op
    // 4. size matches put/delete count
    // 5. scan forward yields keys in ascending order
    // 6. scan with bounds (lo, hi, inclusive flags)
    // 7. scan with limit
    // 8. scanReverse yields descending
    // 9. snapshot+restore round-trip preserves all entries
    // 10. snapshot checksum is stable across runs (canonicalization)
    // 11. start/stop don't throw if absent
  });
}

describe('MemoryKVStore', () => {
  runKVStoreContractTests('MemoryKVStore', async () =>
    new MemoryKVStore<string, number>({ compare: (a, b) => a.localeCompare(b) }),
    { keys: [...], values: [...], compare: ... });
});
```

## Test plan

### `MemoryKVStore.unit.test.ts`
- All steps from the contract suite (parameterized)
- Plus impl-specific edge cases:
  - Empty store: `get` returns undefined, `scan` yields zero entries
  - Single entry: `scan` yields one, `scanReverse` yields one
  - Overwriting `put` doesn't grow `size`
  - `scan` with `limit: 0` yields nothing
  - `scan` with `lo > hi` yields nothing (degenerate range)
  - Concurrency: 100 interleaved put/get with `Promise.all` (JS event loop serializes; test asserts no lost writes)

## Acceptance

- [ ] `KVStoreContract.unit.test.ts` passes
- [ ] `MemoryKVStore.unit.test.ts` passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks; both `K` and `V` flow through
- [ ] Reference impl is in-memory only; NO filesystem code, NO `fs` imports

## Out of scope

- Do NOT ship a filesystem KVStore. Per the rollout rule, persistence backends are consumer-supplied.
- Do NOT ship an LSM-tree backend — that's an adjacent C5 concern (LSM compaction primitives), and the storage backend itself is consumer-side.
- Do NOT integrate with any existing module — A2 is interface + reference impl only.
- Do NOT add wire-format hooks. KVStore is a local persistence boundary, not a network protocol.

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase A2 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/A2-kvstore.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (section A2 is LAW)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/A2-kvstore.md (your brief)

Mirror the QueueStore pattern. In-memory reference only — NO filesystem
code. The contract test suite is consumer-facing; it gets exported
from the library so external impls can self-test.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
