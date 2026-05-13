# Pattern — message envelope (Envelope<T>, wrap, incrementAttempt)

`Envelope<T>` is the common carrier for every queue, DLQ, replay, subscriber,
and idempotent-producer primitive in distributed-core. It standardises the
fields all those primitives need — id, attempt count, FIFO ordering key, dedup
key, delayed delivery, and an attribute bag — so consumers don't reinvent them.

**The envelope is plain data.** No transport, no persistence, no scheduler lives
here. A message is always an `Envelope<T>` at the boundary; the primitive
underneath decides what to do with it.

---

## Building an envelope

```typescript
import { wrap } from 'distributed-core';

// Minimal — library generates a time-sortable ULID id and stamps enqueuedAtMs.
const env = wrap({ jobId: 'abc', payload: 'hello' });

// With routing metadata.
const env2 = wrap(
  { jobId: 'abc', payload: 'hello' },
  {
    groupId: 'tenant-7',        // FIFO ordering — all messages with the same groupId
                                // are dispatched in order to FIFO-aware consumers.
    dedupKey: 'job-abc-v1',    // IdempotentProducer drops re-sends within windowMs.
    delayUntilMs: Date.now() + 60_000,  // Delay queue holds until this ms epoch.
    attributes: { trace: 'req-123', tier: 'premium' },
  },
);
```

---

## Envelope fields at a glance

| Field | Set by | Use |
|---|---|---|
| `id` | `wrap` (ULID default) or override | Dedup, correlation, pagination cursor |
| `body` | `wrap` | Application payload |
| `attributes` | `wrap` / `withAttributes` | Routing keys, trace IDs, tenant labels |
| `enqueuedAtMs` | `wrap` | Age-based monitoring, oldest-pending alerts |
| `attemptCount` | `incrementAttempt` | Retry depth; max-attempts gate |
| `lastAttemptAtMs` | `incrementAttempt` | Backoff calculation |
| `groupId` | `wrap` opts | FIFO ordering within a group |
| `dedupKey` | `wrap` opts | IdempotentProducer dedup window |
| `delayUntilMs` | `wrap` opts | DelayedStore / scheduled delivery |

---

## Retry handling — incrementAttempt

When a handler nacks and the queue prepares to re-deliver, call
`incrementAttempt` before re-enqueuing. The consumer owns when and whether to
retry (the queue state machine calls this, not the application code directly):

```typescript
import { incrementAttempt } from 'distributed-core';

// Inside your queue's nack/retry path:
const retried = incrementAttempt(lease.envelope);
// retried.attemptCount === lease.envelope.attemptCount + 1
// retried.lastAttemptAtMs === Date.now()
await queue.enqueue(retried);
```

Gate on `attemptCount` to route to the DLQ after N failures:

```typescript
if (env.attemptCount >= MAX_ATTEMPTS) {
  await dlq.enqueue(env);
} else {
  await queue.enqueue(incrementAttempt(env));
}
```

---

## Adding attributes — withAttributes

```typescript
import { withAttributes } from 'distributed-core';

const traced = withAttributes(env, { traceId: span.traceId });
// Returns a new envelope; original is unchanged.
```

Attributes are string-only. Structured data belongs in `body`.

---

## FIFO ordering with groupId

Set `groupId` to a tenant, room, or session identifier. FIFO-aware consumers
(and the ConsumerGroup partition assignor) route all messages with the same
`groupId` to the same worker in arrival order:

```typescript
const env = wrap(job, { groupId: `session:${sessionId}` });
```

Messages with different `groupId` values (or no `groupId`) are dispatched
concurrently. Messages within the same `groupId` are sequential.

---

## Producer-side dedup — dedupKey + IdempotentProducer

When a producer retries after a transient failure, it may accidentally enqueue
the same message twice. Wire `IdempotentProducer` to suppress duplicates within
a configurable window (default 5 min, matching SQS FIFO):

```typescript
import {
  wrap,
  InMemoryIdempotentProducer,
  InMemoryDedupStore,
} from 'distributed-core';

const dedupStore = new InMemoryDedupStore();
const producer = new InMemoryIdempotentProducer({
  sink: { enqueue: (e) => queue.enqueue(e) },
  dedupStore,
  windowMs: 5 * 60_000,
});

// Producer retries on transient failure:
const env = wrap(job, { dedupKey: `job:${job.id}:v${job.version}` });
const result = await producer.send(env);

if (!result.accepted) {
  // Duplicate within window — already enqueued with result.existingId.
  logger.info({ existingId: result.existingId }, 'dedup hit — skipped');
}
```

If `dedupKey` is omitted, `IdempotentProducer` always passes the message
through (no dedup possible for anonymous messages).

---

## Delayed delivery — delayUntilMs

Set `delayUntilMs` to defer dispatch until a future ms epoch. Wire a
`DelayedStore` + `DelayedSweeper` to hold and release envelopes on schedule:

```typescript
const scheduled = wrap(job, {
  delayUntilMs: Date.now() + 30 * 60_000,  // deliver in 30 min
});
await delayedStore.schedule(scheduled);
// DelayedSweeper wakes periodically, moves ready envelopes to the live queue.
```

---

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — full composition where Envelope is the carrier throughout
- [`docs/patterns/subscriber.md`](./subscriber.md) — handler receives `Envelope<T>`; ack/nack decisions feed back to the queue
- [`docs/patterns/inspector.md`](./inspector.md) — inspector pagination cursors are envelope ids
