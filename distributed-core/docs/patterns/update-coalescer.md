# Update Coalescer

Use `UpdateCoalescer` when multiple rapid writes to the same logical key
should be batched before being forwarded — reducing downstream fan-out
without losing any individual update.

## When to use

| Scenario | Guidance |
|---|---|
| Real-time collaboration (Yjs, JSON Patch) | Pass `merge` to squash deltas; `onFlush` broadcasts the merged result |
| Presence / cursor updates at high Hz | Coalesce per `userId`; flush at 50–100 ms window |
| Sensor / telemetry fan-out | Coalesce by `sensorId`; flush to TimeSeries DB writer |
| DB change notifications to WebSocket clients | Coalesce per `entityId`; flush to subscriber push |

**Don't use when:** you need every individual update delivered, or your
downstream consumer is already doing its own batching. `UpdateCoalescer`
buffers and flushes — it does not acknowledge individual items.

## Construction

```ts
import { UpdateCoalescer } from 'distributed-core';

const coalescer = new UpdateCoalescer<YjsUpdate>({
  windowMs: 80,           // flush window (fixed; no reset on arrival)
  onFlush: async (key, updates) => {
    // key is the string identifier you passed to buffer()
    await broadcast(key, updates);
  },
  // Optional: combine multiple updates into fewer before onFlush
  merge: (updates) => [mergeUpdates(updates)],
});
```

`windowMs` is a **fixed window** — the timer starts on the first update
for a key and fires once after `windowMs` ms. Subsequent arrivals within
the same window accumulate in the buffer without resetting the timer.

## Buffer and flush

```ts
// Buffer an update — starts a flush timer on first call per key
coalescer.buffer('room-42', yUpdate);

// Subsequent calls within the window accumulate without timer reset
coalescer.buffer('room-42', anotherUpdate);

// Force-flush one key right now (cancels the pending timer)
coalescer.flush('room-42');

// Force-flush all pending keys (e.g. on SIGTERM)
coalescer.flushAll();
```

Flush callback errors are swallowed (best-effort); subsequent windows
will retry for that key. If you need delivery guarantees, pair with a WAL
or an outbox pattern upstream of the coalescer.

## Cancel pending updates

```ts
// Drop buffered updates for a key without calling onFlush
coalescer.cancel('room-42');

// Drop everything (e.g. test teardown)
coalescer.cancelAll();
```

## Inspect pending state

```ts
const keyCount = coalescer.pendingCount;
// → number of keys that have at least one buffered update

const updateCount = coalescer.pendingUpdatesFor('room-42');
// → count of updates buffered for 'room-42'; 0 if none
```

## With merge — squash before flush

The optional `merge` function receives the raw buffer array and returns
the array that `onFlush` receives. Use it to reduce the payload size when
individual deltas can be composited:

```ts
import { mergeUpdates } from 'yjs';

const yjsCoalescer = new UpdateCoalescer<Uint8Array>({
  windowMs: 50,
  onFlush: async (docId, [merged]) => {
    await broadcast(docId, merged);
  },
  merge: (updates) => [mergeUpdates(updates)],
});

// Produces one merged Yjs update per window, not N individual ones
yjsCoalescer.buffer('doc-1', update1);
yjsCoalescer.buffer('doc-1', update2);
// → onFlush receives [ mergeUpdates([update1, update2]) ]
```

Without `merge`, `onFlush` receives the raw `updates` array in arrival
order.

## Graceful shutdown

Timers are `unref()`'d — the coalescer will not prevent the Node.js
process from exiting. Call `flushAll()` in your shutdown path to deliver
buffered updates before exit:

```ts
process.on('SIGTERM', async () => {
  coalescer.flushAll();
  // Optional: wait one window for async onFlush callbacks to settle
  await new Promise(resolve => setTimeout(resolve, windowMs + 20));
  process.exit(0);
});
```

## WebSocket presence example

```ts
import { UpdateCoalescer } from 'distributed-core';

type CursorUpdate = { x: number; y: number; ts: number };

// Keep only the most recent cursor position per user per window
const cursorCoalescer = new UpdateCoalescer<CursorUpdate>({
  windowMs: 60,
  merge: (positions) => [positions[positions.length - 1]], // last-wins
  onFlush: async (userId, [latest]) => {
    // Broadcast to everyone in the room
    room.broadcast({ type: 'cursor', userId, ...latest });
  },
});

ws.on('message', (msg) => {
  const { userId, x, y } = JSON.parse(msg);
  cursorCoalescer.buffer(userId, { x, y, ts: Date.now() });
});
```

## Operational notes

- **Fixed window, not sliding.** The timer starts on the first `buffer()`
  call for a key after a flush (or after `cancel()`). Subsequent arrivals
  within the same window do not reset the timer. This gives a predictable
  flush cadence at the cost of up to `windowMs` latency per batch.
- **Key is a string.** All key-space operations are by string identity.
  If your natural key is a number or composite, convert it before calling
  `buffer()` (e.g. `String(userId)`, `\`${orgId}:${docId}\``).
- **No backpressure.** The internal buffer is unbounded — if `onFlush`
  is slow and updates arrive faster than flushes complete, the buffer
  will grow. Pair with `BackpressureController` if upstream throughput
  is unbounded.
- **`onFlush` is async-safe.** Each flush starts an un-awaited
  `Promise.resolve(onFlush(...))`, so multiple keys can flush
  concurrently. Errors are caught and discarded; the next window is
  unaffected.
