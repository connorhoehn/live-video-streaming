# TTL Store

Use `InMemoryTTLStore<K>` to track per-key expiry times separately from the
values themselves. Pair it with `TTLSweeper<K>` to run background eviction on
any key-based store (KVStore, queue, session map). The library does NOT couple
TTL tracking to any specific backing store — you compose them.

## When to use

| Scenario | Guidance |
|---|---|
| Session / token expiry on a KVStore | `InMemoryTTLStore` + `TTLSweeper` → evict from KVStore in `onExpire` |
| Bounded cache with automatic eviction | Set TTL on write; sweeper handles cleanup |
| Check expiry without a full sweep | `store.isExpired(key)` on the hot path |
| Force immediate sweep (e.g. after bulk TTL changes) | `await sweeper.sweep()` |
| Test TTL logic with a virtual clock | Pass `now: () => mockClock` to both store and sweeper |

## Expirable interface

```ts
import type { Expirable, TTLSpec, TTLState } from 'distributed-core';

// TTLSpec: absolute or relative
const absolute: TTLSpec = { kind: 'absolute', expiresAtMs: Date.now() + 60_000 };
const relative: TTLSpec = { kind: 'relative', ttlMs: 60_000 };  // normalised at call time

// Expirable<K> contract
store.setTTL(key, { kind: 'relative', ttlMs: 30_000 });  // overwrite any prior TTL
const state: TTLState | null = store.getTTL(key);         // { expiresAtMs } | null
store.clearTTL(key);                                       // PERSIST equivalent
const expired: boolean = store.isExpired(key);            // cheap check
const iter: IterableIterator<K> = store.expiredKeys();    // ascending expiresAtMs order
```

`isExpired(key, nowMs?)` is cheap — O(1) map lookup. Use it on the hot read
path to gate stale entries before serving them.

## InMemoryTTLStore

```ts
import { InMemoryTTLStore } from 'distributed-core';

const ttlStore = new InMemoryTTLStore<string>({
  now: () => Date.now(),  // optional — inject a virtual clock for tests
});

ttlStore.setTTL('session:abc', { kind: 'relative', ttlMs: 5 * 60_000 });
// Check later
if (ttlStore.isExpired('session:abc')) {
  sessionMap.delete('session:abc');
}
```

`InMemoryTTLStore` stores expiry times in a `Map` (O(1) point access) indexed
by a sorted array (O(log N) binary search in `expiredKeys`). All operations
are synchronous.

## TTLSweeper — background eviction

`TTLSweeper` walks `expiredKeys()` on an interval and calls your `onExpire`
callback, then invokes `clearTTL` on the store. The sweep is where actual
eviction (deletion from the backing store) happens:

```ts
import { TTLSweeper } from 'distributed-core';

const sweeper = new TTLSweeper<string>({
  expirable: ttlStore,
  intervalMs: 10_000,     // sweep every 10s
  batchSize: 500,         // max keys evicted per tick (default 1000)
  metrics: metricsRegistry,

  onExpire: async (key) => {
    // Called before clearTTL — do the actual eviction here
    await sessionKVStore.delete(key);
  },

  onExpireError: (err, key) => {
    // onExpire threw — clearTTL is NOT called; next sweep retries
    logger.error('eviction failed', { key, err });
  },
});

await sweeper.start();
// → first sweep fires after intervalMs

await sweeper.stop();
// → cancels next tick; awaits any in-flight sweep
```

### Manual sweep

```ts
const result = await sweeper.sweep();
// → { keysExpired: 14, durationMs: 3 }
// If a sweep is already in flight, sweep() waits for it and returns its result
```

`sweep()` fires immediately regardless of the cadence. Use it after bulk TTL
changes (e.g. a large import) to avoid waiting for the next tick.

## Composing with a KVStore

The TTL store is intentionally separate from the value store. Compose them
in your wrapper:

```ts
class TTLKVStore<V> {
  private readonly kv = new Map<string, V>();
  private readonly ttl = new InMemoryTTLStore<string>();

  set(key: string, value: V, ttlMs: number): void {
    this.kv.set(key, value);
    this.ttl.setTTL(key, { kind: 'relative', ttlMs });
  }

  get(key: string): V | undefined {
    if (this.ttl.isExpired(key)) {
      this.kv.delete(key);
      this.ttl.clearTTL(key);
      return undefined;
    }
    return this.kv.get(key);
  }

  getTTLStore(): InMemoryTTLStore<string> {
    return this.ttl;
  }
}

// Wire the sweeper against the TTL half
const sweeper = new TTLSweeper({
  expirable: store.getTTLStore(),
  intervalMs: 60_000,
  onExpire: (key) => { store.kv.delete(key); },
});
await sweeper.start();
```

## Metrics

When `metrics` is supplied to `TTLSweeper`:

| Metric | Type | Meaning |
|---|---|---|
| `ttl.sweep.total` | Counter | Sweeps started |
| `ttl.keys.expired` | Counter | Keys for which `onExpire` ran successfully |
| `ttl.sweep.duration` | Histogram | Wall-clock duration of one sweep (ms) |

## Operational notes

- **TTL is stored separately from values.** The library does not know about the
  backing store. `clearTTL` only removes the expiry record — your `onExpire`
  callback must delete the value from the backing store.
- **`onExpire` errors are retried.** When `onExpire` rejects, `clearTTL` is
  NOT called. The key stays in the sorted index and the next sweep retries.
  Wire `onExpireError` to log or alert on persistent failures.
- **`batchSize` caps per-tick work.** With a large store and a short
  `intervalMs`, individual ticks may not exhaust all expired keys. Remaining
  keys are swept on the next tick. Tune `batchSize` to keep tick latency
  under 10ms.
- **Single sweep at a time.** If the previous tick is still running when the
  next fires, the tick is skipped. `sweep()` shares the same in-flight
  promise — concurrent callers join the current sweep.
- **`stop()` awaits in-flight sweeps.** After `await sweeper.stop()`, no
  further `onExpire` calls will fire. Safe to call before shutting down the
  backing store.
- **Clock injection for tests.** Pass a shared virtual clock to both
  `InMemoryTTLStore` and `TTLSweeper` to advance time deterministically
  without `setTimeout` wrangling.
