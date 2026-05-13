# Pattern — changefeed / watch (ChangeFeed + CursorEvictedError + SecondaryIndexHook)

This is the recipe for subscribing to key-value state mutations as they are
applied — DynamoDB Streams / CDC-style. Every write, update, or delete on a
partition emits a `Mutation<K,V>` that async subscribers see in order.

**Primary use cases:**

- Materialized views and read models (CQRS read side)
- Async secondary index maintenance (see `SecondaryIndexHook` for the sync path)
- External replication / downstream sinks
- Audit logs and event sourcing tails

---

## Core primitives

| Concern | Primitive |
|---|---|
| Mutation log per partition | `ChangeFeed<K,V>` interface |
| In-process / test implementation | `InMemoryChangeFeed<K,V>` |
| Resumable subscription cursor | `Cursor` (opaque string) + `CursorEvictedError` |
| Synchronous in-apply-path hook | `SecondaryIndexHook<K,V>` |

---

## Basic subscription

```typescript
import {
  InMemoryChangeFeed,
  CursorEvictedError,
} from 'distributed-core';

const feed = new InMemoryChangeFeed<string, MyValue>({ capacity: 10_000 });

// Producer side — called from inside the apply path (Raft apply, KV write, etc.)
function applyWrite(key: string, value: MyValue, prev: MyValue | undefined) {
  feed.publish({
    type: 'put',
    key,
    value,
    previousValue: prev,
    timestamp: Date.now(),
  });
}

// Consumer side — starts from the oldest retained mutation.
async function watchAll() {
  let cursor: string | null = null;
  while (true) {
    try {
      for await (const { cursor: c, type, key, value } of feed.subscribe(cursor)) {
        cursor = c;           // persist this — use as resume point on reconnect
        await processMutation(type, key, value);
      }
    } catch (err) {
      if (err instanceof CursorEvictedError) {
        // The ring buffer overflowed — cursor is stale.
        // Snapshot current state and restart from beginning.
        await snapshotCurrentState();
        cursor = null;        // resubscribe from oldest retained
        continue;
      }
      throw err;
    }
    break; // iterator completed (feed stopped)
  }
}
```

---

## Cursor persistence for resumable consumers

A cursor identifies a position in the mutation log. Persist the cursor so a
restarting consumer does not re-process the entire history:

```typescript
// Load from durable store (KVStore, filesystem, etc.)
let cursor: string | null = await store.get('feed-cursor:partition-0') ?? null;

for await (const m of feed.subscribe(cursor)) {
  await processMutation(m);
  cursor = m.cursor;
  await store.set('feed-cursor:partition-0', cursor);  // durable checkpoint
}
```

**Multiple concurrent consumers** each get their own independent iterator and
cursor — subscribing twice does not block either reader.

---

## Handling CursorEvictedError

`InMemoryChangeFeed` uses a bounded ring buffer (default capacity 10 000
mutations). When a slow consumer falls behind by more than `capacity` mutations,
the oldest entries are dropped and its cursor becomes invalid.

```
CursorEvictedError
  └─ snapshot underlying state (consistent read of the partition)
     └─ resubscribe with cursor = null (starts from oldest retained)
        └─ apply snapshot + mutations to rebuild your read model
```

This is the same pattern as DynamoDB Streams "expired iterator" recovery. The
snapshot must be taken under the same concurrency guarantees as the writes
(e.g. inside a Raft read-lock or at a quorum-read snapshot offset).

---

## InMemoryChangeFeed limitations

| Property | InMemoryChangeFeed |
|---|---|
| Durability | None — data lost on process restart |
| Retention | Bounded ring buffer; oldest mutations evicted when full |
| Throughput | Single-thread; not suitable for >100k mutations/s |
| Default capacity | 10 000 mutations |

For durable / lossless feeds, implement `ChangeFeed<K,V>` over WAL, RaftLog,
or an external stream store. The library ships the interface; consumers bring
durability.

```typescript
// Custom durable implementation (consumer-side)
class WALChangeFeed<K,V> implements ChangeFeed<K,V> {
  // Wire to a WAL partition; cursor is the WAL offset string.
  subscribe(cursor: Cursor | null): AsyncIterable<MutationWithCursor<K,V>> { ... }
  publish(mutation: Mutation<K,V>): void { ... }
}
```

---

## SecondaryIndexHook — synchronous in-apply update

For _lightweight_ index maintenance that must happen synchronously inside the
apply path (before the write is visible to readers), use `SecondaryIndexHook`.
Heavy async work (network calls, separate-partition writes) goes in a
`ChangeFeed` subscriber instead.

```typescript
import type { SecondaryIndexHook, Mutation } from 'distributed-core';

// A simple inverted-index hook.
class TagIndex implements SecondaryIndexHook<string, { tags: string[] }> {
  private readonly index = new Map<string, Set<string>>();  // tag → keys

  onMutation(m: Mutation<string, { tags: string[] }>): void {
    // Remove old tags.
    for (const tag of m.previousValue?.tags ?? []) {
      this.index.get(tag)?.delete(m.key);
    }
    // Add new tags (or remove key on delete).
    if (m.type === 'put') {
      for (const tag of m.value?.tags ?? []) {
        if (!this.index.has(tag)) this.index.set(tag, new Set());
        this.index.get(tag)!.add(m.key);
      }
    }
  }

  lookupByTag(tag: string): ReadonlySet<string> {
    return this.index.get(tag) ?? new Set();
  }
}

// Wire the hook into the apply path.
const tagIndex = new TagIndex();
// Inside your state machine's applyCommand():
//   tagIndex.onMutation(mutation);
//   feed.publish(mutation);
```

SecondaryIndexHook implementations **must not throw** — an exception in
`onMutation` kills the apply path. Do all fallible work in a `ChangeFeed`
subscriber instead.

---

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — uses ChangeFeed as an audit tail for job events
- [`docs/patterns/consumer-group.md`](./consumer-group.md) — fan-out pattern when you have many consumers across partitions
