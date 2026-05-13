# Pattern — idempotent producer (IdempotentProducer + DedupStore)

When a producer retries after a transient failure it may enqueue the same
message twice. `IdempotentProducer<T>` wraps any queue sink with SQS-FIFO-style
deduplication: a `dedupKey` on the envelope gates repeated sends within a
configurable window (default 5 minutes).

The happy path is covered in [`docs/patterns/envelope.md`](./envelope.md#producer-side-dedup--dedupkey--idempotentproducer).
This page covers the mechanics behind it: `DedupStore` atomicity, rollback
safety on enqueue failure, cluster-wide vs per-queue scope, and memory bounds.

---

## How it works

```
producer.send(env)
  │
  ├─ env.dedupKey absent  → pass through to sink (no dedup)
  │
  └─ env.dedupKey present
       │
       ├─ DedupStore.putIfAbsent(dedupKey, env.id, windowMs)
       │     ├─ reserved: true  → call sink.enqueue(env)
       │     │                      ├─ success → return { accepted: true, id }
       │     │                      └─ throws  → DedupStore.invalidate(dedupKey)
       │     │                                   re-throw (next retry can succeed)
       │     └─ reserved: false → return { accepted: false, existingId }
       │                          (drop — SQS semantics, no throw)
```

`putIfAbsent` is atomic in the JS event-loop sense. Two concurrent `send()`
calls with the same `dedupKey` cannot both reserve it; the later caller
observes the reservation and short-circuits.

---

## Rollback safety

If `sink.enqueue(env)` throws after `putIfAbsent` reserved the key, the
producer calls `DedupStore.invalidate(dedupKey)` to remove the phantom
reservation. The next retry with the same `dedupKey` takes the `reserved: true`
path normally — no permanent phantom entries:

```typescript
// This is handled internally by InMemoryIdempotentProducer.
// Shown here to explain the guarantee.
const result = store.putIfAbsent(key, env.id, windowMs);
if (result.reserved) {
  try {
    await sink.enqueue(env);
  } catch (err) {
    store.invalidate(key);  // let the next retry through
    throw err;
  }
}
```

---

## Dedup scope — per-queue vs cluster-wide

`InMemoryDedupStore` is per-process. For cluster-wide dedup, back the store
with a `KVStore` (keyed `dedup:${dedupKey}`) and a TTL primitive:

```typescript
import type { DedupStore } from 'distributed-core';

class KVDedupStore implements DedupStore {
  constructor(private readonly kv: KVStore<string, string>) {}

  putIfAbsent(key: string, id: string, ttlMs: number): PutIfAbsentResult {
    // CAS: only write if key is absent or expired.
    const existing = this.kv.get(`dedup:${key}`);
    if (existing !== null) return { reserved: false, existingId: existing };
    this.kv.setWithTTL(`dedup:${key}`, id, ttlMs);
    return { reserved: true };
  }

  get(key: string): string | null {
    return this.kv.get(`dedup:${key}`);
  }

  invalidate(key: string): void {
    this.kv.delete(`dedup:${key}`);
  }

  size(): number { return this.kv.size(); }
  clear(): void { this.kv.clear(); }
}
```

Scope the store to match your consistency requirement:
- **Per-queue**: one `InMemoryDedupStore` per queue — simple, no coordination.
- **Per-tenant**: one store per `groupId` — prevents cross-tenant dedup
  collision when different tenants use the same logical key.
- **Cluster-wide**: one Raft-backed or Redis-backed store — required when
  producers run on multiple nodes and any node may retry.

---

## Memory bounds with TTLSweeper

`InMemoryDedupStore` uses lazy expiry — entries clean up on the next `get` or
`putIfAbsent` that touches them. For high-throughput producers generating many
short-lived keys, pair the store with `TTLSweeper` to actively reclaim memory:

```typescript
import { InMemoryDedupStore, TTLSweeper } from 'distributed-core';

const store = new InMemoryDedupStore({ windowMs: 5 * 60_000 });
const sweeper = new TTLSweeper({ store, intervalMs: 60_000 });
sweeper.start();

// On shutdown:
sweeper.stop();
```

Without a sweeper, the store grows proportionally to the number of unique
`dedupKey` values seen within the window — acceptable for low-throughput
producers, but profile before production for high-volume cases.

---

## Choosing the dedupKey

The key should uniquely identify "this logical operation, this attempt version":

| Producer context | Suggested key |
|---|---|
| Job submitted by a user | `job:${jobId}:v${jobVersion}` |
| Retry of a failed pipeline step | `step:${runId}:${stepId}:attempt${n}` |
| Idempotent HTTP webhook | `webhook:${event.id}` |
| Scheduled cron tick | `cron:${jobName}:${tickEpochMin}` |

Avoid reusing the same key across logically different operations — a collision
would drop the second message silently.

---

## Testing with InMemoryIdempotentProducer

```typescript
import {
  wrap,
  InMemoryIdempotentProducer,
  InMemoryDedupStore,
} from 'distributed-core';

const enqueued: unknown[] = [];
const sink = { enqueue: async (e) => { enqueued.push(e); } };
const producer = new InMemoryIdempotentProducer({
  sink,
  dedupStore: new InMemoryDedupStore(),
  windowMs: 5_000,
});

const env = wrap({ value: 42 }, { dedupKey: 'op-1' });
const r1 = await producer.send(env);    // { accepted: true, id: env.id }
const r2 = await producer.send(env);    // { accepted: false, existingId: env.id }
assert.equal(enqueued.length, 1);       // only one message reached the sink
```

---

## See also

- [`docs/patterns/envelope.md`](./envelope.md) — `dedupKey` on the envelope; quick-start wiring
- [`docs/patterns/job-queue.md`](./job-queue.md) — IdempotentProducer is the T2 layer in the full composition
