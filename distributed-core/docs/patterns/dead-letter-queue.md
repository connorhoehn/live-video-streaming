# Pattern: Dead-Letter Queue (DLQ)

**Primitives:** `DeadLetterQueue<T>`, `InMemoryDeadLetterQueue`, `RetryBackoffQueue`

**When to use:** Your queue processes messages that can transiently fail.
After exhausting retries, those messages should land somewhere inspectable
rather than being silently dropped — so ops can see what failed, fix the
downstream bug, and redrive the messages without losing them.

---

## Wiring DLQ to RetryBackoffQueue

`RetryBackoffQueue` calls `dlqHandler` once a message exceeds `maxRetries`.
Pass a closure that stores the failed envelope into your DLQ:

```typescript
import {
  InMemoryDeadLetterQueue, RetryBackoffQueue,
} from 'distributed-core';

// 1. Create the DLQ — give it a sink that re-enqueues on redrive
const dlq = new InMemoryDeadLetterQueue<JobBody>({
  redriveSink: { enqueue: (env) => sourceQueue.enqueue(env) },
  attemptHistoryCap: 10,  // keep last 10 attempt errors per entry (default: 5)
});

// 2. Wire dlqHandler into RetryBackoffQueue
const retryQueue = new RetryBackoffQueue({
  store: hintStore,
  maxRetries: 5,
  baseDelayMs: 500,
  backoffFactor: 2,
  jitter: 0.2,
  dlqHandler: async (hint, _reason) => {
    await dlq.put(hint.envelope, {
      lastError: hint.lastError ?? 'unknown',
      failedAtMs: Date.now(),
      totalAttempts: hint.attempts,
    });
  },
});
```

After `maxRetries` failures, the message moves from the retry queue into
`dlq` — it no longer blocks any other processing.

---

## Inspecting the DLQ

```typescript
// List all entries (paginated)
const page = await dlq.list({ limit: 50 });
// page.items: DLQEntry<JobBody>[]
// page.nextCursor: string | null — pass as cursor for the next page

// Filter by time window
const recent = await dlq.list({
  sinceMs: Date.now() - 3_600_000,  // last hour
  limit: 50,
});

// Filter by error pattern
const timeouts = await dlq.list({
  failureKindMatches: /timeout/i,
});

// Single-entry lookup
const entry = await dlq.peek(envelopeId);
// entry.attemptHistory  — per-attempt error + timestamp (capped)
// entry.lastError       — most-recent error message
// entry.totalAttempts   — total attempt count across retries

// Size check
const stuck = await dlq.size();
```

---

## Remediation

### Redrive individual entries (after fixing the downstream bug)

```typescript
// Redrive specific ids — re-enqueues and removes from DLQ on success
const result = await dlq.redrive([id1, id2], {
  resetAttempts: true,  // give messages a fresh retry budget
});
// result.redriven  — count successfully re-enqueued
// result.failed    — [{id, reason}] for any that couldn't be redriven
```

### Batch redrive

```typescript
// Redrive all entries from the last hour (safety cap: default 100)
const result = await dlq.redriveAll({
  filter: { sinceMs: Date.now() - 3_600_000 },
  resetAttempts: true,
  limit: 200,  // override the 100-entry default cap
});
```

### Purge entries that should never be retried

```typescript
// Purge messages that match a specific error pattern
await dlq.purgeAll({
  filter: { failureKindMatches: /InvalidPayload/ },
});
```

---

## Persistence: swapping in a durable DLQ

`InMemoryDeadLetterQueue` loses entries on restart. For production, implement
`DeadLetterQueue<T>` backed by a KVStore:

```typescript
import type { DeadLetterQueue, DLQEntry, PutOptions } from 'distributed-core';

class KVStoreDLQ<T> implements DeadLetterQueue<T> {
  constructor(private readonly store: KVStore<string, DLQEntry<T>>) {}

  async put(env: Envelope<T>, opts: PutOptions): Promise<void> {
    const existing = await this.store.get(env.id);
    const history = [...(existing?.attemptHistory ?? []),
                     { atMs: opts.failedAtMs, error: opts.lastError }].slice(-10);
    await this.store.set(env.id, { envelope: env, ...opts, attemptHistory: history });
  }

  // implement list / peek / size / redrive / redriveAll / purge / purgeAll
  // backed by store.scan() + store.delete()
}
```

Wire it in place of `InMemoryDeadLetterQueue` — the `dlqHandler` and all
admin calls stay the same.

---

## Inspector integration

`DLQEntry<T>` extends the structural `DLQEntryLike<T>` shape, so T13's
Inspector helpers accept DLQ entries directly:

```typescript
import { aggregateFailures, summarizeQueue } from 'distributed-core';

const entries = (await dlq.list({ limit: 500 })).items;
const summary = summarizeQueue(entries);
// summary.topErrors    — most-frequent failure patterns
// summary.oldestEntry  — ms since the oldest stuck message
```

Use `stuckLeases({ thresholdMs })` from `Inspector` to cross-correlate
DLQ entries with long-running leases in the source queue.

---

## See also

- `src/messaging/queue/DeadLetterQueue.ts` — full interface + InMemoryDeadLetterQueue
- `src/messaging/handoff/RetryBackoffQueue.ts` — dlqHandler wiring point
- `docs/patterns/inspector.md` — DLQEntryLike, aggregateFailures, summarizeQueue
- `docs/patterns/subscriber.md` — nack(lease, { retry: false }) alternative path to DLQ
