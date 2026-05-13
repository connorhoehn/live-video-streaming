# Pattern — high-throughput batched queue (BatchedQueue)

The default job-queue pattern issues one consensus round per enqueue and one
per dequeue. Under high throughput, those rounds become the ceiling.
`BatchedQueue<T,L>` collapses N operations into a single round — N enqueues
become one `enqueueBatch`, N dequeues become one `leaseBatch`.

**The library does NOT ship a queue state machine.** `BatchedQueue` is a
contract — your Raft state machine implements it by treating the entire batch
as one command. The reference `InMemoryBatchedQueue` is the in-process impl
for tests and single-node use.

---

## When to use this pattern

| Scenario | Use BatchedQueue? |
|---|---|
| < 50 messages/s, interactive latency matters | No — single-item ops are simpler |
| ≥ 50 messages/s OR Raft-replicated queue | **Yes** — amortise consensus cost |
| High-volume producer with at-least-once guarantee | **Yes** — `enqueueBatch` tracks per-item accept/fail |
| Already using `Subscriber` for push-style consumption | Yes — `BatchedQueue` adapts to `SubscribableQueue` |

---

## Enqueueing a batch

```typescript
import { wrap, InMemoryBatchedQueue } from 'distributed-core';

const queue = new InMemoryBatchedQueue<MyJob>();

const envelopes = jobs.map((j) => wrap(j, { groupId: j.tenantId }));
const result = await queue.enqueueBatch(envelopes);

// Per-item outcome — index aligned to input array.
for (const { index, id } of result.accepted) {
  logger.debug({ id }, `job[${index}] enqueued`);
}
for (const { index, reason } of result.failed) {
  logger.error({ reason }, `job[${index}] rejected`);
  await dlq.enqueue(envelopes[index]);  // consumer's fallback decision
}
```

The `failed` array exists for Raft-backed impls that can reject items
(e.g. entry too large, schema validation). `InMemoryBatchedQueue` never fails
items — all go to `accepted`.

---

## Leasing and completing a batch

```typescript
import type { BatchLease } from 'distributed-core';

const WORKER = 'worker-0';
const leases: BatchLease<MyJob>[] = await queue.leaseBatch(WORKER, {
  maxMessages: 100,       // acquire up to 100 at once
  durationMs: 60_000,     // visibility window per lease
  nowMs: Date.now(),
});

// Process concurrently within the batch.
await Promise.all(leases.map(async (lease) => {
  try {
    await processJob(lease.envelope.body);
    return lease;   // collect for completeBatch
  } catch {
    return null;    // collect for nackBatch
  }
})).then(async (results) => {
  const ok = results.filter((r): r is BatchLease<MyJob> => r !== null);
  const fail = results.filter((r) => r === null);

  if (ok.length)   await queue.completeBatch(ok);
  if (fail.length) await queue.nackBatch(/* failed leases */, { retry: true });
});
```

`completeBatch` / `nackBatch` return a `BatchCompleteResult` with per-item
`completed` and `failed` arrays — useful for surfacing stuck leases.

---

## Adapting to Subscriber for push-style consumption

`InMemoryBatchedQueue` ships a built-in `asSubscribableQueue()` that adapts it
to T8's `SubscribableQueue<T, BatchLease<T>>` (single-item receive/ack/nack):

```typescript
import { InMemorySubscriber } from 'distributed-core';

const subscriber = new InMemorySubscriber({
  queue: queue.asSubscribableQueue(),  // sleep-based polling fallback
  handler: async (body, lease) => { /* ... */ },
  concurrency: 4,
  visibilityTimeoutMs: 30_000,
});

await subscriber.start();
```

This gives you the auto-ack / heartbeat / drain semantics of `Subscriber`
while the underlying queue still batches its Raft operations. The adapter uses
a 5ms sleep-poll. For production long-polling, wire a `Notifier` (T5) between
the queue and the subscriber instead (see `docs/patterns/notifier.md`).

---

## Visibility timeout and autoSweep

Expired leases (past `leaseExpiresAtMs`) are invisible to new workers but still
tracked in inflight. Call `sweepExpiredLeases` to return them to pending:

```typescript
// Manual sweep in tests (pass nowMs to override the clock)
const swept = await queue.sweepExpiredLeases(fakeNow);

// Automatic sweep at construction time
const queue = new InMemoryBatchedQueue({
  autoSweep: { enabled: true, intervalMs: 5_000 },
});

// Stop the sweep timer on shutdown
queue.destroy();
```

Each sweep increments `envelope.attemptCount` (matches SQS
`ApproximateReceiveCount`). Wire `maxAttempts` in `QueueAdmin` to route
high-count envelopes to DLQ before calling `nackBatch`.

---

## Migration shim — batchEnqueueViaSink

If your queue doesn't support real batching yet, `batchEnqueueViaSink`
provides a `BatchEnqueueResult`-shaped interface over a single-item sink.
No amortisation, but the call surface is identical so swapping in a real
batched impl later requires no upstream changes:

```typescript
import { batchEnqueueViaSink } from 'distributed-core';

const sink = { enqueue: (e) => stateMachine.enqueue(e) };
const result = await batchEnqueueViaSink(sink, envelopes);
// result.accepted / result.failed — same shape as BatchedQueue.enqueueBatch
```

Once your state machine gains batch support, replace `batchEnqueueViaSink`
with a real `BatchedQueue` impl — callers see no difference.

---

## InMemoryBatchedQueue for tests

```typescript
const queue = new InMemoryBatchedQueue<string>();
await queue.enqueueBatch([wrap('a'), wrap('b'), wrap('c')]);

const leases = await queue.leaseBatch('w0', { maxMessages: 2, durationMs: 5_000, nowMs: Date.now() });
assert.equal(leases.length, 2);
await queue.completeBatch(leases);
assert.equal(queue.inspectPending().length, 1);  // 'c' still pending
```

---

## Operational notes

- **No max batch size enforcement.** Wrap with your own size check before
  `enqueueBatch` if needed (Raft entry limits, SQS 10-item maximum).
- **`failed` for Raft impls.** In-memory always populates `accepted` only. A
  Raft-backed impl should populate `failed` on entry-size or schema rejection
  so callers can retry only the failed items.
- **`sweepExpiredLeases` is manual in tests.** When `autoSweep` is off, call
  `queue.sweepExpiredLeases(nowMs)` explicitly to simulate visibility timeout
  expiry without real `setTimeout` delays.

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — full composition; BatchedQueue is the T3 layer
- [`docs/patterns/subscriber.md`](./subscriber.md) — push-style consumption; adapts via SubscribableQueue
- [`docs/patterns/envelope.md`](./envelope.md) — building envelopes for `enqueueBatch`
- [`docs/patterns/notifier.md`](./notifier.md) — long-poll alternative to sleep-poll in `asSubscribableQueue`
