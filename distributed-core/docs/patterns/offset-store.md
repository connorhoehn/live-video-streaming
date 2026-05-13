# Offset Store

Use `OffsetStore` to durably track consumer-group progress — which offset each
`(groupId, partitionId)` pair has committed. On restart, a consumer reads its
last committed offset to resume without reprocessing. This mirrors Kafka's
`__consumer_offsets` internal topic.

The library ships a reference `InMemoryOffsetStore` and two decorators:
`FencedOffsetStore` (reject stale-worker commits) and `MeteredOffsetStore`
(live `committed_offset` gauge). Compose them in front of your own
KVStore-backed or Raft-replicated store for production durability.

## When to use

| Scenario | Guidance |
|---|---|
| Track consumer-group progress across restarts | `InMemoryOffsetStore` for dev; durable backend for production |
| Prevent a fenced-out worker from overwriting progress | Wrap with `FencedOffsetStore`; use `commitFenced(generation)` |
| Live `dc_consumer_group_committed_offset` metric | Wrap with `MeteredOffsetStore` |
| Operator reset to beginning/end of a partition | `store.reset(groupId, partitionId, 'earliest' | 'latest')` |

## OffsetStore interface

```ts
import type { OffsetStore, CommittedOffset } from 'distributed-core';

// Commit progress after processing a batch
await store.commit(groupId, partitionId, offset, metadata?);

// Resume point on restart
const committed: CommittedOffset | null = await store.fetch(groupId, partitionId);
if (committed) {
  consumer.seekTo(committed.offset + 1);
}

// Inspect committed groups / partitions
const groups = await store.listGroups();
const partitions = await store.listPartitionsForGroup(groupId);

// Operator reset
await store.reset(groupId, partitionId, 'earliest');   // → offset 0
await store.reset(groupId, partitionId, 'latest');     // → calls latestResolver
await store.reset(groupId, partitionId, 1234);         // → exact offset

// Drop a (groupId, partitionId) entry
const removed: boolean = await store.remove(groupId, partitionId);
```

`commit` is idempotent — repeated commits overwrite. The library does NOT
enforce monotonicity (commit at offset 5 after offset 10 is allowed); add a
decorator if your consumer requires it.

## InMemoryOffsetStore

```ts
import { InMemoryOffsetStore } from 'distributed-core';

const store = new InMemoryOffsetStore({
  // Optional: inject a clock for committedAtMs (tests)
  now: () => Date.now(),
  // Required only when reset(..., 'latest') is used
  latestResolver: async (groupId, partitionId) => queue.highWatermark(partitionId),
});
```

**Not durable.** Use for tests and single-process dev. For production, back
the interface with a KVStore, keyed `${groupId}:${partitionId}`, or a Raft
state machine for cluster-wide consensus.

## FencedOffsetStore — stale worker protection

Wraps any `OffsetStore` and rejects commits whose `generation` is lower than
the highest generation previously accepted for that `(groupId, partitionId)`.
This prevents a worker that was evicted from a consumer-group rebalance from
overwriting the progress committed by its replacement.

```ts
import { FencedOffsetStore, StaleGenerationError } from 'distributed-core';

const store = new FencedOffsetStore(innerStore);

// Worker commit — generation comes from ConsumerGroup.current().generation
try {
  await store.commitFenced(groupId, partitionId, offset, generation);
} catch (err) {
  if (err instanceof StaleGenerationError) {
    // This worker has been fenced out — stop processing this partition
    worker.halt(partitionId);
  }
}
```

`StaleGenerationError` carries `groupId`, `partitionId`,
`attemptedGeneration`, and `currentGeneration` for structured logging.

`commitFenced` accepts equal-generation writes (idempotent retry). The
undecorated `commit(...)` passthrough remains for operator resets that
intentionally bypass fencing.

```ts
// Inspect current generation without a commit attempt
const gen: number | null = store.generationFor(groupId, partitionId);
```

## MeteredOffsetStore — live committed-offset gauge

Wraps any `OffsetStore` and calls `metrics.setCommittedOffset(partitionId,
offset)` on every `commit` and `reset`, keeping the
`dc_consumer_group_committed_offset` gauge current instead of stale at join
time:

```ts
import { MeteredOffsetStore } from 'distributed-core';
import { ConsumerGroupMetrics } from 'distributed-core';

const metricsForGroup = new ConsumerGroupMetrics(metricsRegistry, groupId);
const store = new MeteredOffsetStore(innerStore, metricsForGroup);
```

Wire one `MeteredOffsetStore + ConsumerGroupMetrics` pair per consumer group.
The `groupId` label is fixed at construction — commits for a different
`groupId` string succeed at the inner store but do not update this gauge.

## Full decorator composition

```ts
const store = new MeteredOffsetStore(
  new FencedOffsetStore(
    new InMemoryOffsetStore({ latestResolver }),
  ),
  metricsForGroup,
);
```

Order matters only in that `MeteredOffsetStore.commit` reads the offset it
just committed — either order produces the same gauge value. The convention
above (Metered → Fenced → raw store) ensures the gauge reflects only commits
that passed fencing.

## Durable backend

For production deployments, implement `OffsetStore` over your persistence
layer:

```ts
import type { OffsetStore, CommittedOffset, OffsetResetTarget } from 'distributed-core';

class KVOffsetStore implements OffsetStore {
  constructor(private readonly kv: KVStore<string, CommittedOffset>) {}

  async commit(groupId: string, partitionId: string, offset: number, metadata?: string) {
    await this.kv.set(`${groupId}:${partitionId}`, {
      offset, metadata, committedAtMs: Date.now(),
    });
  }

  async fetch(groupId: string, partitionId: string) {
    return this.kv.get(`${groupId}:${partitionId}`);
  }

  // ... listGroups, listPartitionsForGroup, reset, remove
}
```

Then wrap with decorators as needed:

```ts
const store = new MeteredOffsetStore(
  new FencedOffsetStore(new KVOffsetStore(kvStore)),
  metricsForGroup,
);
```

## Operational notes

- **`reset('latest')` requires a resolver.** Construct `InMemoryOffsetStore`
  (or your custom impl) with `latestResolver` if any code path calls
  `reset(..., 'latest')`. Without it, the call throws at runtime.
- **`listGroups` / `listPartitionsForGroup` are O(n).** Index for these if
  using a KV-backed store in a high-group-count deployment.
- **Not thread-safe across processes.** `InMemoryOffsetStore` is single-process.
  For cluster-wide commit consensus, back the interface with a Raft state machine
  or distributed KVStore so all nodes read the same committed offset.
- **At-least-once vs exactly-once.** The library does not enforce delivery
  semantics. Commit AFTER processing for at-least-once. For exactly-once, use a
  transactional KVStore and commit the offset in the same transaction as the
  side-effect.
