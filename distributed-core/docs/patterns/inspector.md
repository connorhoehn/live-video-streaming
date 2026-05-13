# Pattern — queue introspection and stuck-lease detection (Inspector)

This is the recipe for operator-grade queue visibility: find stuck jobs, page
through pending messages, get a summary of queue health, and inspect DLQ failure
patterns — without coupling to a specific queue state machine.

Operators can locate stuck pipeline jobs under 30 seconds during an incident
by wiring `findStuckLeases` behind an admin endpoint.

---

## Core primitives

| Concern | Primitive |
|---|---|
| Find hung leases | `findStuckLeases(leases, { thresholdMs, nowMs })` |
| Paginate pending messages | `paginatePending(pending, { limit, cursor })` |
| Aggregate queue health | `summarizeQueue({ pending, inflight, dlq, nowMs })` |
| DLQ failure breakdown | `aggregateFailures(dlq, { sinceMs? })` |
| Async consumer-facing surface | `QueueInspector<T,L>` interface |
| In-process reference impl | `InMemoryQueueInspector<T,L,D>` |

All pure helpers take an explicit `nowMs` (no clock calls) so they are
deterministic and safe on the Raft apply path.

---

## Finding stuck leases

A lease is "stuck" when `nowMs - leasedAtMs >= thresholdMs` — independently of
whether the visibility window has expired. This surfaces handlers that have been
running too long, which is the operational signal for "something is wrong":

```typescript
import { findStuckLeases } from 'distributed-core';

const stuck = findStuckLeases(stateMachine.getInflight(), {
  thresholdMs: 5 * 60_000,  // 5 minutes
  nowMs: Date.now(),
});

for (const lease of stuck) {
  logger.warn({
    workerId: lease.workerId,
    ageMs: Date.now() - lease.leasedAtMs,
    messageId: lease.envelope.id,
  }, 'stuck lease detected');
}
```

Note: `thresholdMs` is a business-level threshold ("too long"), NOT the
visibility-timeout. A lease that expired by 100 ms is not necessarily stuck; one
held for 10 minutes probably is.

---

## Paginating pending messages

```typescript
import { paginatePending } from 'distributed-core';

// First page.
let page = paginatePending(stateMachine.getPending(), { limit: 50 });

while (page.nextCursor !== null) {
  for (const envelope of page.items) {
    console.log(envelope.id, envelope.attributes);
  }
  page = paginatePending(stateMachine.getPending(), {
    limit: 50,
    cursor: page.nextCursor,
  });
}
```

The cursor is an opaque envelope id from the last item on the previous page.
When the underlying pending array grows between pages, the next page starts
after the cursor position — no items are skipped or duplicated as long as the
cursor id is still present. If the cursor id is gone (e.g. the message was
dequeued), the page returns empty with `nextCursor: null`.

---

## Queue summary

```typescript
import { summarizeQueue } from 'distributed-core';

const summary = summarizeQueue({
  pending: stateMachine.getPending(),
  inflight: stateMachine.getInflight(),
  dlq: dlqStore.getAll(),
  nowMs: Date.now(),
});

// { pending: 42, inflight: 8, failed: 3, oldestPendingAgeMs: 12500, failureBreakdown: [...] }
```

Use `summary.oldestPendingAgeMs` in a health-check — if it climbs above your
SLA, workers may be stuck or underprovisioned.

---

## DLQ failure breakdown

```typescript
import { aggregateFailures } from 'distributed-core';

// Errors in the last hour.
const failures = aggregateFailures(dlqStore.getAll(), {
  sinceMs: Date.now() - 60 * 60_000,
});

for (const row of failures.breakdown) {
  // { errorClass: 'TimeoutError', count: 7, lastSeenMs: 1715000000000 }
  console.log(row.errorClass, row.count);
}
```

---

## Wiring QueueInspector behind an admin endpoint

The library does NOT ship an HTTP or CLI surface. Wire `InMemoryQueueInspector`
behind your own admin route:

```typescript
import { InMemoryQueueInspector } from 'distributed-core';

const inspector = new InMemoryQueueInspector<MyJob, MyLease, MyDLQEntry>({
  getPending: () => stateMachine.getPending(),
  getInflight: () => stateMachine.getInflight(),
  getDlq: () => dlqStore.getAll(),
});

// In your Express / Fastify admin router:
app.get('/admin/queue/summary', async (_req, res) => {
  const summary = await inspector.summary({ nowMs: Date.now() });
  res.json(summary);
});

app.get('/admin/queue/stuck', async (_req, res) => {
  const stuck = await inspector.stuckLeases({ thresholdMs: 5 * 60_000 });
  res.json(stuck);
});

app.get('/admin/queue/pending', async (req, res) => {
  const page = await inspector.pending({
    limit: Number(req.query.limit) || 50,
    cursor: req.query.cursor as string | undefined,
  });
  res.json(page);
});
```

---

## Body redaction for PII

When pending messages contain tenant data, LLM prompts, or PII, redact before
serving to operators:

```typescript
import { redactPage } from 'distributed-core';

const page = await inspector.pending({ limit: 50 });
const redacted = redactPage(page, (env) => ({
  ...env,
  payload: { ...env.payload, prompt: '[REDACTED]' },
}));
res.json(redacted);
```

---

## Testing with InMemoryQueueInspector

The reference impl reads directly from sync state providers — no Raft, no I/O:

```typescript
const inspector = new InMemoryQueueInspector({
  getPending: () => [envelope1, envelope2],
  getInflight: () => [leaseA],
  getDlq: () => [],
});

const summary = await inspector.summary({ nowMs: Date.now() });
assert.equal(summary.pending, 2);
assert.equal(summary.inflight, 1);
```

---

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — full composition: Inspector + Subscriber + DLQ + ConsumerGroup
- [`docs/patterns/stuck-pipeline.md`](./stuck-pipeline.md) — pipeline-specific stuck-run detection using `StuckRunDetector`
