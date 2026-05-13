# Delayed Delivery

Use `InMemoryDelayedStore` + `DelayedSweeper` to schedule envelopes for
future delivery. This is the right primitive for retry-with-backoff, scheduled
notifications, deferred pipeline triggers, and any "process this later"
pattern — without pulling in an external scheduler or cron system.

## When to use

| Scenario | Guidance |
|---|---|
| DLQ retry with exponential backoff | Re-enqueue failed envelope with `delayUntilMs = now + backoffMs` |
| Scheduled notification ("send at 9am") | Set `delayUntilMs` to target epoch ms; sweeper promotes at deadline |
| Rate-limited fan-out (spread load over time) | Jitter `delayUntilMs` across a time window before inserting |
| Deferred pipeline step (async approval) | Store in DelayedStore until approval timestamp; promote to resume queue |

**Don't use when:** you need guaranteed delivery after process restarts.
`InMemoryDelayedStore` is in-memory only — pair with a WAL or Raft snapshot
for durability (see "Durability" below).

## The scheduling contract: `Envelope.delayUntilMs`

`DelayedStore` reads the standard `Envelope<T>` field `delayUntilMs`. Set it
before inserting:

```ts
import type { Envelope } from 'distributed-core';

const env: Envelope<OrderEvent> = {
  id: crypto.randomUUID(),
  payload: orderEvent,
  delayUntilMs: Date.now() + 30_000, // deliver in 30 seconds
};
```

Envelopes without `delayUntilMs` (or `delayUntilMs = 0`) are immediately due
and promoted on the next sweep.

## Store setup

```ts
import { InMemoryDelayedStore } from 'distributed-core';

const store = new InMemoryDelayedStore<OrderEvent>();

store.add(env);        // insert (idempotent: replaces prior entry for same id)
store.has(env.id);     // → true
store.size();          // → 1
store.nextDueAt();     // → epoch ms of the earliest entry, null when empty
```

`add()` is idempotent — inserting the same `env.id` twice replaces the
previous entry with the new schedule. Use this to reschedule (e.g. change
backoff window) without a separate `remove()`.

## Sweeper setup

```ts
import { DelayedSweeper } from 'distributed-core';

const sweeper = new DelayedSweeper<OrderEvent>({
  store,
  intervalMs: 1_000,          // check for due entries every second
  batchSize: 500,             // cap work per tick (default 1000)
  onPromote: async (env) => {
    await readyQueue.enqueue(env); // re-enter the main processing queue
  },
  onPromoteError: (err, env) => {
    logger.error('promotion failed; will retry next tick', { err, id: env.id });
    // Sweeper automatically re-inserts env back into the store on error
  },
});

await sweeper.start();
// ... later
await sweeper.stop(); // drains in-flight sweep before resolving
```

The sweeper never throws from its tick loop — errors route to
`onPromoteError` and the failed envelope is re-inserted for the next tick.

## DLQ + DelayedStore: retry with backoff

The canonical composition: a dead-letter queue feeds back into the delayed
store with increasing backoff:

```ts
import { DeadLetterQueue, InMemoryDelayedStore, DelayedSweeper } from 'distributed-core';

const dlq = new DeadLetterQueue<JobPayload>({ maxItems: 10_000 });
const retryStore = new InMemoryDelayedStore<JobPayload>();

dlq.on('enqueued', (env) => {
  const attempt = (env.metadata?.attempt as number ?? 0) + 1;
  const backoffMs = Math.min(1000 * 2 ** attempt, 60_000); // cap at 60s
  retryStore.add({ ...env, delayUntilMs: Date.now() + backoffMs,
    metadata: { ...env.metadata, attempt } });
});

const retrySweeper = new DelayedSweeper<JobPayload>({
  store: retryStore,
  intervalMs: 500,
  onPromote: async (env) => mainQueue.enqueue(env),
});
await retrySweeper.start();
```

## Adaptive tick cadence

For low-volume stores with long delays, polling every second is wasteful. Use
`nextDueAt()` to sleep exactly until the next delivery is due:

```ts
// Custom sweeper using nextDueAt for adaptive cadence
async function adaptiveSweep(store: InMemoryDelayedStore<T>, onPromote: ...) {
  while (running) {
    const nextMs = store.nextDueAt();
    const sleepMs = nextMs ? Math.max(0, nextMs - Date.now()) : 30_000;
    await sleep(sleepMs);
    for (const env of store.popDue(Date.now())) {
      await onPromote(env);
    }
  }
}
```

`DelayedSweeper` uses a fixed `intervalMs` for simplicity; build an adaptive
loop like the above when average delay >> `intervalMs`.

## Durability

`InMemoryDelayedStore` is wiped on restart. For durable delayed delivery:

1. **WAL + restore**: call `store.snapshot()` before checkpointing; call
   `store.restore(snapshot)` on startup to reload the sorted entries.
2. **Raft state machine**: propose an `ADD_DELAYED` command through Raft so
   all replicas keep a consistent delayed queue. `snapshot()` / `restore()`
   integrate with Raft snapshot transfer.

## Operational notes

- **O(k) promotion**: entries sorted by `(delayUntilMs, seq)`; `popDue()` is
  O(k) where k = entries promoted, not O(n).
- **Single in-flight sweep**: if an `onPromote` callback is slow and a tick
  fires before the previous sweep finishes, the new tick is skipped — no
  overlapping sweeps.
- **Batch cap**: `batchSize` prevents a large backlog from blocking the event
  loop in a single tick; remaining due entries pick up on the next tick.
- **Timers are `unref()`'d**: a quiescent sweeper won't prevent the process
  from exiting. Call `stop()` in your shutdown path to await any in-flight
  sweep before exit.
