# Durable Queue Manager

`DurableQueueManager` is a WAL-backed in-process queue with SQS-style semantics:
visibility timeout, per-message retry counter, automatic dead-letter on exhaustion,
and crash recovery by replaying the WAL on startup. Use it when you need
a reliable work queue inside a single node without an external broker.

## When to use

| Scenario | Guidance |
|---|---|
| Async task processing with retry | `enqueue` + `consume` + `ack`/`nack` |
| Crash-safe work queue (survives restart) | `enablePersistence: true` — WAL rebuilt on `initialize()` |
| Inspect failed messages after exhaustion | `getDeadLetterMessages(queue)` |
| Multiple workers on the same queue | Multiple `consume()` calls — dispatched round-robin |
| Flush a backlogged queue | `purgeQueue(queue)` — drops all pending messages |

## Construction and lifecycle

```ts
import { DurableQueueManager } from 'distributed-core';

const qm = new DurableQueueManager(cluster.localNodeId, {
  walDir: './data/queues',    // default
  enablePersistence: true,    // default
  defaultMaxAttempts: 3,      // default
  visibilityTimeout: 30_000,  // 30s — auto-nack if handler doesn't ack (default)
  pollInterval: 100,          // dispatch interval in ms (default)
});

// Must call initialize() before enqueue/consume
await qm.initialize();
// → reads the WAL and rebuilds any in-flight state from before the last crash

// On shutdown
await qm.close();
// → flushes WAL, stops poll timers, clears visibility timers
```

`initialize()` and `close()` are idempotent.

## Producing messages

```ts
const messageId = await qm.enqueue('email:send', {
  to: 'alice@example.com',
  subject: 'Hello',
});
// → 'qmsg-1715021234567-<uuid>'
```

Each message gets an auto-generated `id`, is persisted to the WAL before being
placed in the in-memory queue, and immediately triggers a dispatch attempt.

Custom metadata (useful for routing or audit) can be attached:

```ts
await qm.enqueue('export:pdf', { reportId: 'r-42' }, {
  tenantId: 't-99',
  priority: 'high',
});
```

## Consuming messages

```ts
import type { QueueMessage, QueueHandler } from 'distributed-core';

const handler: QueueHandler = async (message: QueueMessage) => {
  await sendEmail(message.payload);
  await qm.ack(message.id);  // removes from processing
};

const consumerId = qm.consume('email:send', handler);
```

Multiple consumers on the same queue are dispatched round-robin:

```ts
const c1 = qm.consume('export:pdf', workerA);
const c2 = qm.consume('export:pdf', workerB);

// Later
qm.removeConsumer(c1);
```

## Acknowledging messages

```ts
// Success — removes message from the queue permanently (DELETE in WAL)
await qm.ack(messageId);

// Failure — increments attempts; re-queues after visibilityTimeout (default)
await qm.nack(messageId);

// Failure — re-queues with a custom visibility delay
await qm.nack(messageId, 5_000);  // visible again after 5s
```

When `message.attempts` reaches `message.maxAttempts`, `nack` moves the
message to the dead-letter store instead of re-queuing it.

## Automatic retry and dead-letter

Handler failures are caught automatically — the queue auto-nacks a message
when the handler throws:

```ts
// This is handled automatically — you do NOT need a try/catch:
const handler: QueueHandler = async (msg) => {
  await riskyOperation(msg.payload);
  await qm.ack(msg.id);
  // If riskyOperation throws, the queue calls nack(msg.id) automatically
};
```

Additionally, if a handler neither acks nor nacks within `visibilityTimeout`,
the queue auto-nacks the message — protecting against handler hangs.

After `defaultMaxAttempts` nacks, the message moves to the dead-letter queue:

```ts
const failed = qm.getDeadLetterMessages('email:send');
// → QueueMessage[] with status: 'dead-letter'
```

## Stats and inspection

```ts
const stats = qm.getQueueStats('email:send');
// {
//   pending: 4,
//   processing: 1,
//   completed: 102,
//   deadLetter: 3,
//   totalEnqueued: 110,
//   totalAcked: 102,
//   totalNacked: 7,
//   consumerCount: 2,
// }

// All queue names with known state
const queues = qm.getAllQueues();

// Flush all pending messages (does not affect in-flight or dead-letter)
await qm.purgeQueue('email:send');
```

## Events

```ts
qm.on('message-enqueued', (msg: QueueMessage) => {
  metrics.inc('queue.enqueued', { queue: msg.queue });
});

qm.on('message-dispatched', (msg: QueueMessage) => { });

qm.on('message-acked', (msg: QueueMessage) => {
  metrics.inc('queue.completed', { queue: msg.queue });
});

qm.on('message-nacked', (msg: QueueMessage) => {
  metrics.inc('queue.nacked', { queue: msg.queue, attempt: String(msg.attempts) });
});

qm.on('message-dead-lettered', (msg: QueueMessage) => {
  alerting.fire('queue-dead-letter', { queue: msg.queue, messageId: msg.id });
});
```

## Crash recovery

When `enablePersistence: true`, `initialize()` replays the WAL and rebuilds
in-memory state:

- `CREATE` entries: message restored as `pending`
- `UPDATE` + `status: 'pending'` entries: re-queued nacked message restored
- `UPDATE` + `status: 'dead-letter'` entries: moved to dead-letter
- `DELETE` entries: message was acked; counted in stats only

Messages that were `processing` when the process crashed are treated as pending
(their in-flight state is not persisted) and redelivered. The visibility timeout
effectively handles this — a message that was processing at crash time has its
`visibleAfter` set to the crash timestamp, so it becomes visible immediately.

## Operational notes

- **Single-node only.** `DurableQueueManager` does not coordinate across cluster
  nodes. For cluster-wide queues, use the `job-queue.md` pattern (Raft-backed).
- **Round-robin dispatch is per-queue.** The index resets implicitly when
  consumers are removed. Adding many consumers dynamically will cause some
  consumers to be skipped briefly until the index wraps.
- **`visibilityTimeout` is the handler deadline.** Set it higher than the p99
  of your handler latency. If the handler consistently runs close to the
  timeout, increase it or reduce work per message.
- **WAL is a single file per node.** All queues share `durable-queue.wal` in
  `walDir`. High enqueue rates across many queues will serialize to one write
  path. For high-throughput scenarios consider separate `DurableQueueManager`
  instances with distinct `walDir` values.
- **`enablePersistence: false` for tests.** In-memory only — no WAL, no
  `walDir` needed, faster test cycles.
