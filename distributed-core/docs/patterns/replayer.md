# Pattern — replay from offset (Replayer, CQRS read-model rebuild)

`Replayer<T>` walks a slice of an append-only envelope log and invokes a
handler per envelope. Use it to reprocess past events after fixing a bug,
bootstrap a new consumer with full history, or rebuild a CQRS read model from
the event log.

**The library does NOT ship a durable log.** `InMemoryReplayLog<T>` is the
reference impl (array-backed, offset = array index). Durable consumers wire
their own `ReplayLog<T>` over WAL or a time-indexed external store.

---

## Core primitives

| Concern | Primitive |
|---|---|
| Walk a log slice | `Replayer<T>` interface |
| Append-only log + replayer | `ReplayLog<T>` (extends Replayer) |
| In-process reference | `InMemoryReplayLog<T>` |
| Offset address space | `OffsetSpec` — number, `{atMs}`, `'earliest'`, `'latest'` |

---

## Basic replay

```typescript
import { InMemoryReplayLog, wrap } from 'distributed-core';

const log = new InMemoryReplayLog<OrderEvent>();

// Producer side — append events as they happen.
log.append(wrap({ type: 'order.created', orderId: '1' }));
log.append(wrap({ type: 'order.paid',    orderId: '1' }));
log.append(wrap({ type: 'order.shipped', orderId: '1' }));

// Replay from the beginning.
const result = await log.replay({
  from: 'earliest',
  handler: async (env, ctx) => {
    await readModel.apply(env.body, ctx.offset);
  },
});
// result.replayed   === 3
// result.lastOffset === 2
// result.aborted    === false
```

---

## OffsetSpec — addressing a slice

| Value | Meaning |
|---|---|
| `'earliest'` | Offset 0 (start of log) |
| `'latest'` | Current end-of-log |
| `number` | Explicit 0-indexed offset |
| `{ atMs: number }` | First entry with `enqueuedAtMs >= atMs` (time-seek) |

`to` is exclusive — `from: 0, to: 10` replays offsets 0–9.

```typescript
// Reprocess only the last hour's events.
await log.replay({
  from: { atMs: Date.now() - 60 * 60_000 },
  to: 'latest',
  handler: myHandler,
});

// Replay a specific range (e.g. after identifying a bad batch).
await log.replay({
  from: 500,
  to: 750,
  handler: myHandler,
});
```

---

## Error semantics — first failure aborts

If the handler throws, replay stops immediately and re-throws. `lastOffset`
tells you the last successfully-handled offset so you can resume:

```typescript
let bookmark = -1;
try {
  const result = await log.replay({ from: 'earliest', handler });
  bookmark = result.lastOffset;
} catch (err) {
  logger.error({ lastOffset: bookmark }, 'replay failed');
  // Resume from bookmark + 1 on next attempt.
  await log.replay({ from: bookmark + 1, handler });
}
```

Commit `lastOffset` to an `OffsetStore` (`groupId: 'replay', partitionId:
'main'`) for durable progress tracking across process restarts.

---

## Idempotency requirement

Replay produces duplicates if a handler has already processed the offset on a
prior run (e.g. crash mid-replay). **The handler MUST be idempotent.** Common
patterns:

```typescript
// Use the envelope id as an idempotency key.
handler: async (env, ctx) => {
  if (await processedIds.has(env.id)) return;  // skip already-seen
  await readModel.apply(env.body);
  await processedIds.add(env.id);
},
```

---

## Aborting a long replay

Pass an `AbortSignal` to stop replay early (e.g. on service shutdown):

```typescript
const ac = new AbortController();
process.on('SIGTERM', () => ac.abort());

const result = await log.replay({
  from: 'earliest',
  signal: ac.signal,
  handler: async (env, ctx) => {
    if (ctx.signal.aborted) return;
    await readModel.apply(env.body);
  },
});

if (result.aborted) {
  logger.info({ lastOffset: result.lastOffset }, 'replay interrupted — resuming next start');
}
```

---

## Concurrency > 1 for throughput

Default `concurrency: 1` is strict offset order. With higher concurrency,
invocation starts in offset order but completion may interleave. The handler
must tolerate out-of-order completion when `concurrency > 1`:

```typescript
await log.replay({
  from: 'earliest',
  concurrency: 8,          // 8 parallel handler calls at once
  handler: async (env) => {
    await publishToReadModel(env.body);
    // handler must be safe to run out-of-completion-order
  },
});
```

Use `concurrency: 1` when offset ordering is required (FIFO state machines,
projections with sequential dependencies).

---

## Durable log wiring

Replace `InMemoryReplayLog` with a WAL-backed impl for durability. Only
`append` and `replay` are required — the contract is intentionally minimal:

```typescript
class WALReplayLog<T> implements ReplayLog<T> {
  append(env: Envelope<T>): number { /* write to WAL, return offset */ }
  size(): number { /* return WAL length */ }
  at(offset: number): Envelope<T> | null { /* read WAL entry */ }
  clear(): void { /* truncate WAL (destructive — use with care) */ }
  async replay(opts: ReplayOptions<T>): Promise<ReplayResult> {
    // Seek to opts.from, iterate, invoke opts.handler per entry.
  }
}
```

For time-based seek (`{ atMs }`), build a secondary timestamp index alongside
the WAL — `InMemoryReplayLog` does a linear scan which is fine for small logs
but not for production volumes.

---

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — Replayer is the T17 layer; composes with OffsetStore (T7)
- [`docs/patterns/changefeed.md`](./changefeed.md) — async mutation stream (push); Replayer is pull-style over a historical log
- [`docs/patterns/envelope.md`](./envelope.md) — `enqueuedAtMs` on the envelope is what time-based seek reads
