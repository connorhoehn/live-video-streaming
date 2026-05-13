# Pattern — push-consumer with auto-ack and visibility heartbeat (Subscriber)

This is the recipe for "just give me a handler" message processing: you provide a
function, the subscriber manages the worker pool, ack/nack, visibility-timeout
renewals, and graceful shutdown. Consumers no longer roll their own visibility
refresher for long-running handlers.

**The library does NOT ship a queue.** `Subscriber` sits on top of any queue
via the `SubscribableQueue<T,L>` adapter — four methods the consumer wires over
their own state machine.

---

## What problem this solves

You have a queue and want to process messages concurrently with:

- Bounded worker pool (concurrency control = backpressure — no internal prefetch)
- Automatic ack on handler success, nack on throw
- Visibility heartbeat so long-running handlers don't have their lease expire mid-work
- Clean shutdown: drain in-flight or abort immediately, with a hard timeout ceiling

---

## Auto-ack semantics

| Handler return | Queue call |
|---|---|
| `void` or `{ kind: 'ack' }` | `queue.ack(lease)` |
| `{ kind: 'nack', retry?: true }` | `queue.nack(lease, { retry: true })` |
| `{ kind: 'nack', retry: false }` | `queue.nack(lease, { retry: false })` — routes to DLQ |
| throws | `queue.nack(lease, { retry: true })` |

---

## Wiring the SubscribableQueue adapter

The adapter wraps your state machine's receive / ack / nack operations:

```typescript
import type { SubscribableQueue, SubscriberLease } from 'distributed-core';

// Minimal lease your queue emits.
interface MyLease extends SubscriberLease<MyJob> {
  readonly leaseId: string;
}

const myQueue: SubscribableQueue<MyJob, MyLease> = {
  async receive(workerId, { timeoutMs, visibilityMs }) {
    return stateMachine.poll({ timeoutMs, visibilityMs, workerId });
  },
  async ack(lease) {
    await stateMachine.ack(lease.leaseId);
  },
  async nack(lease, opts) {
    await stateMachine.nack(lease.leaseId, opts);
  },
  // Optional — only needed when visibilityRenewMs is set.
  async extendVisibility(lease, additionalMs) {
    await stateMachine.extendLease(lease.leaseId, additionalMs);
  },
};
```

---

## Starting a subscriber

```typescript
import { InMemorySubscriber } from 'distributed-core';

const sub = new InMemorySubscriber<MyJob, MyLease>();

await sub.start({
  queue: myQueue,
  concurrency: 4,            // 4 parallel workers
  visibilityTimeoutMs: 60_000,  // lease held for 60 s
  visibilityRenewMs: 20_000,    // heartbeat every 20 s (requires extendVisibility)

  handler: async (envelope, ctx) => {
    if (ctx.signal.aborted) return { kind: 'nack', retry: true };

    await doWork(envelope.payload, ctx.signal);
    return { kind: 'ack' };
  },

  onError: (err, ctx) => {
    logger.error({ phase: ctx.phase, workerId: ctx.workerId }, err);
  },
});
```

### HandlerContext

| Field | Description |
|---|---|
| `signal` | `AbortSignal` fired on `stop({ drain: false })` or timeout. Long-running handlers should respect it. |
| `attemptCount` | From the lease (0 on first attempt). Use to log retry depth. |
| `workerId` | Pool worker identifier — useful for scoped logging. |

---

## Graceful shutdown

```typescript
// Drain: wait for in-flight handlers to finish (up to 30 s).
const result = await sub.stop({ drain: true, timeoutMs: 30_000 });
console.log(`drained: ${result.drained}, outstanding: ${result.outstanding}`);

// Abort: fire AbortSignal immediately; handlers that respect it can exit early.
await sub.stop({ drain: false });
```

Combine with the preStop hook for zero-downtime Kubernetes deploys — see
[`docs/patterns/k8s-prestop-drain.md`](./k8s-prestop-drain.md).

---

## Visibility heartbeat

When `visibilityRenewMs` is set and the queue exposes `extendVisibility`, the
subscriber runs an in-process heartbeat that calls
`extendVisibility(lease, visibilityTimeoutMs)` every `visibilityRenewMs`. This
prevents the lease from expiring during a legitimately long handler.

If `extendVisibility` is absent on your adapter, the heartbeat is silently
skipped and `onError` fires once at startup so you notice the misconfiguration.

---

## Concurrency is the backpressure

The subscriber does NOT prefetch. When all `concurrency` workers are busy, no
new `receive` calls are issued. Set `concurrency` to match how many simultaneous
handlers your downstream can absorb.

---

## Testing with InMemorySubscriber

`InMemorySubscriber` is the reference impl — same contract, in-process. Tests
inject a mock `SubscribableQueue`:

```typescript
const received: MyJob[] = [];
const sub = new InMemorySubscriber<MyJob, MockLease>();
await sub.start({
  queue: mockQueue,
  concurrency: 1,
  visibilityTimeoutMs: 5_000,
  handler: async (env) => { received.push(env.payload); },
});
await sub.stop();
assert.deepEqual(received, [job1, job2]);
```

---

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — full job-queue composition (Subscriber + DLQ + Inspector + ConsumerGroup)
- [`docs/patterns/k8s-prestop-drain.md`](./k8s-prestop-drain.md) — wiring `sub.stop()` into a K8s preStop hook
- [`docs/patterns/consumer-group.md`](./consumer-group.md) — when you need partition-level fan-out rather than a shared worker pool
