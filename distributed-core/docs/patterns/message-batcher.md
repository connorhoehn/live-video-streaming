# Message Batcher

`MessageBatcher` groups outbound messages by destination into time-bounded
batches with priority ordering and optional compression. Use it when you
want to coalesce many small messages into fewer larger sends to reduce
per-message overhead (TLS handshakes, syscalls, header bytes).

## When to use

| Scenario | Guidance |
|---|---|
| High-frequency messages to the same peer | Batch to amortize per-send overhead |
| Mixed urgent + bulk traffic | Use `urgent: true` to bypass batching for critical messages |
| Bandwidth-limited links with compressible payloads | Enable `enableCompression` — auto-tries LZ4, falls back to zlib |
| Test/e2e fixtures asserting batch behavior | Wire to `batch-ready` event |

`MessageBatcher` is a transport-layer utility. No production cluster
transport currently embeds one — the primary consumers are test and e2e
fixtures.

## Construction

```ts
import { MessageBatcher } from 'distributed-core';
import type { BatchOptions } from 'distributed-core';

const batcher = new MessageBatcher({
  maxBatchSize: 100,          // flush when queue reaches this count (default)
  maxBatchSizeBytes: 1_048_576, // flush when queue reaches 1 MB (default)
  flushInterval: 50,          // periodic flush every 50 ms (default)
  maxBatchAge: 5_000,         // flush if oldest message is > 5 s old (default)
  enableCompression: true,    // compress if batch >= compressionThreshold (default)
  compressionThreshold: 1024, // 1 KB — skip compression for small batches (default)
  priorityLevels: 5,          // valid range: [1, priorityLevels] (default 5)
});
```

## Lifecycle

```ts
await batcher.start(); // idempotent; flush timers are created lazily
await batcher.stop();  // cancels all pending timers, clears queues
```

## Adding messages

```ts
// Enqueue for batching — returns a message ID
const id = batcher.addMessage(
  'node-us-east-2',           // destination key
  Buffer.from(payload),       // Buffer or string
  3,                          // priority (1 = lowest, priorityLevels = highest)
  false,                      // urgent: false = batch normally
);

// Urgent messages bypass batching and emit 'urgent-batch-ready' immediately
const urgentId = batcher.addMessage(
  'node-us-east-2',
  Buffer.from(criticalPayload),
  5,
  true,  // urgent — fires synchronously, no timer involved
);

// Bulk enqueue
const ids = batcher.addMessages([
  { destination: 'node-a', data: Buffer.from('a'), priority: 2 },
  { destination: 'node-b', data: Buffer.from('b') },
]);
```

Higher-priority messages within a destination queue are flushed first.

## Flush triggers

A destination's queue is flushed automatically when any of the following
occurs:

1. Queue reaches `maxBatchSize` messages.
2. Queue reaches `maxBatchSizeBytes` bytes.
3. Oldest message age exceeds `maxBatchAge`.
4. Periodic `flushInterval` timer fires.

Force a flush manually:

```ts
batcher.flushDestination('node-us-east-2');  // one destination
batcher.flushAll();                           // all queued destinations
batcher.flushByPriority(4);                  // flush messages with priority >= 4
```

## Consuming batches

Wire event listeners before calling `start()`:

```ts
batcher.on('batch-ready', (batch: MessageBatch) => {
  // batch.destination, batch.messages[], batch.totalSize, batch.compressed
  await transport.send(batch.destination, serializeBatch(batch));
});

batcher.on('urgent-batch-ready', (batch: MessageBatch) => {
  // Single-message batch — send immediately
  await transport.send(batch.destination, serializeBatch(batch));
});
```

`MessageBatch` shape:

```ts
{
  id: string,            // unique batch ID
  destination: string,
  messages: BatchedMessage[],  // priority-sorted (highest first)
  totalSize: number,     // bytes
  priority: number,      // average of message priorities, rounded
  createdAt: number,     // ms since epoch
  compressed: boolean,   // true if LZ4/zlib was applied
}
```

## Inspecting queue state

```ts
batcher.getPendingCount('node-us-east-2');  // messages in queue
batcher.getPendingDestinations();           // destinations with queued messages
batcher.getStats();
// {
//   totalBatches: number,
//   totalMessages: number,
//   avgBatchSize: number,
//   avgCompressionRatio: number,
//   pendingMessages: number,
//   queuedDestinations: number,
// }
```

## Events

```ts
batcher.on('started', () => { });
batcher.on('stopped', () => { });
batcher.on('message-queued', ({ messageId, destination, priority, queueSize }) => { });
batcher.on('batch-ready', (batch: MessageBatch) => { });
batcher.on('urgent-batch-ready', (batch: MessageBatch) => { });
batcher.on('priority-batch-ready', (batch: MessageBatch) => { });
batcher.on('all-flushed', ({ destinationCount }) => { });
batcher.on('compression-error', ({ error, destination, batchId }) => { });
```

## Operational notes

- **Priority sorting is per-destination.** Each destination has its own
  priority-ordered queue. Priority has no effect across destinations.
- **Compression is best-effort.** If LZ4 is not installed, the batcher
  falls back to Node's built-in `zlib.deflateSync`. Compression is only
  applied when `totalSize >= compressionThreshold` and the compressed
  output is at least 10% smaller.
- **`stop()` drops queued messages.** There is no drain-on-shutdown.
  Call `flushAll()` before `stop()` if you need in-flight messages to be
  emitted before teardown.
- **Timers are unref'd.** An idle batcher does not hold the Node.js event
  loop open.
- **`urgent: true` bypasses all batching logic.** The message is emitted
  immediately as a single-message batch on `urgent-batch-ready` and never
  enters the destination queue.

## See also

- `src/transport/MessageBatcher.ts` — full implementation
- `docs/patterns/update-coalescer.md` — fixed-window key-based batching
  (simpler if you only need merge-on-key, not per-destination priority queues)
