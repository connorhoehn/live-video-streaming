# U1 — Per-key TTL primitive

## Goal

Ship a generic `Expirable<K>` interface + in-memory reference + background `TTLSweeper` that any keyed store can compose with.

## Why

Four future consumers (SQS, DynamoDB, Cassandra, Redis) each reinvent per-key TTL. A primitive lands once.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` — section U1 (LAW)
2. `docs/specs/library-expansion-2/01-rationale.md`
3. `src/persistence/kv/KVStore.ts` — pattern for in-memory reference impls
4. `src/persistence/kv/MemoryKVStore.ts` — sorted-map structure to reuse

## Files to create

### Source
- `src/persistence/ttl/Expirable.ts` — interface + `TTLSpec` + `TTLState`
- `src/persistence/ttl/InMemoryTTLStore.ts` — reference impl (sorted by `expiresAtMs`)
- `src/persistence/ttl/TTLSweeper.ts` — background sweeper class
- `src/persistence/ttl/index.ts` — barrel

### Tests
- `test/unit/persistence/ttl/InMemoryTTLStore.unit.test.ts`
- `test/unit/persistence/ttl/TTLSweeper.unit.test.ts`

### Public exports
Add to `src/index.ts`: `Expirable`, `TTLSpec`, `TTLState`, `InMemoryTTLStore`, `TTLSweeper`, `TTLSweepResult`.

## Concrete signatures

Lift from `00-system-context.md` § U1 verbatim.

## Implementation notes

- `InMemoryTTLStore`: backed by `Map<K, number>` (key → expiresAtMs) + a sorted index by expiresAtMs for `expiredKeys()` to be O(log N) on the cutoff.
- `TTLSweeper`: timer-driven; one in-flight sweep at a time; `batchSize` cap so a sweep over 1M keys doesn't block.
- `setTTL` with `kind: 'relative'`: convert to absolute via `now() + ttlMs`.
- `clearTTL`: remove from both map and sorted index.
- `expiredKeys(now)`: iterate up to the first entry whose `expiresAtMs > now`.

## Test plan

### `InMemoryTTLStore.unit.test.ts`
- `setTTL` (absolute / relative) → `getTTL` returns the absolute timestamp
- `clearTTL` removes; subsequent `getTTL` returns null
- `isExpired` true when now > expiresAtMs
- `expiredKeys` yields only keys with expired TTL, sorted by expiry
- Re-`setTTL` overwrites prior TTL
- Empty store: `expiredKeys` yields nothing

### `TTLSweeper.unit.test.ts`
- Start → tick fires `onExpire(key)` for each expired key, then store `clearTTL`s it
- Async `onExpire` is awaited
- Concurrent ticks: second tick during in-flight is no-op
- `batchSize` caps work per tick
- `stop` cancels and awaits in-flight
- `sweep()` forces an immediate sweep
- Metrics emitted: `ttl.sweep.total`, `ttl.keys.expired`, `ttl.sweep.duration`

## Acceptance
- [ ] All listed unit tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] No filesystem code

## Out of scope
- KVStore integration — consumers wire it themselves
- Persistent TTL store — interface only; in-memory ref only
- Hierarchical TTL (parent TTL applied to children) — application concern

## Dispatch context

```
Implement U1 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U1-ttl.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U1 is LAW)
2. docs/specs/library-expansion-2/01-rationale.md
3. docs/specs/library-expansion-2/phases/U1-ttl.md (your brief)

Worktree is your absolute working dir. NEVER write to /Users/dev/Projects/distributed-core directly.

Don't expand scope. Surface unstated dependencies.
```
