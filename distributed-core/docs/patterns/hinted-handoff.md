# Pattern: Hinted Handoff Queue

**Primitives:** `HintedHandoffQueue`, `RetryBackoffQueue`, `InMemoryQueueStore`,
`HintedHandoffTargetLog`

**When to use:** You need to send a message to a peer node that is currently
offline (SUSPECT or DEAD in the membership table) and cannot afford to drop it.
When the peer recovers, the queue drains automatically and the message is
delivered. Use this for anything where fire-and-forget PubSub is insufficient
— ownership transfers during rolling deploys, notification delivery,
cross-node state sync.

---

## Standalone use

```typescript
import { HintedHandoffQueue } from 'distributed-core';

const hhq = new HintedHandoffQueue({
  // Persistence backend — see "QueueStore backends" below
  queueStoreFactory: (targetId) => new InMemoryQueueStore(targetId),
  retentionMs: 4 * 60 * 60 * 1000,  // 4h TTL (default)
  maxQueueDepth: 10_000,             // per target (default)
  maxInFlightPerTarget: 16,          // concurrent drain slots (default)
});
await hhq.start();

// Enqueue a message for an offline peer
const hintId = await hhq.enqueue('node-2', { type: 'ownership-transfer', resourceId: 'room-abc' });

// When the peer recovers, drain and process
for await (const hint of hhq.drain('node-2')) {
  try {
    await sendToNode('node-2', hint.payload);
    await hhq.ack(hint.id);    // removes from store
  } catch {
    await hhq.nack(hint.id);   // leaves in store; next drain retries
  }
}

// Monitoring
const total = await hhq.size();
const forNode2 = await hhq.sizeFor('node-2');
```

---

## Wiring into Cluster for automatic drain-on-recovery

When you pass `hhq` to `Cluster.create()`, the facade wires
`FailureDetector.node-recovered` to drain hints automatically — you don't need
to call `drain()` yourself:

```typescript
import { HintedHandoffQueue, Cluster } from 'distributed-core';

const hhq = new HintedHandoffQueue({
  queueStoreFactory: (id) => new InMemoryQueueStore(id),
});

const cluster = await Cluster.create({
  nodeId,
  topic: 'my-app',
  pubsub: { type: 'redis', url: process.env.REDIS_URL! },
  registry: { type: 'wal', walPath: '/data/cluster.wal' },
  hhq,   // wired here — Cluster owns start/stop and drain-on-recovery
  metrics,
});
await cluster.start();

// Enqueue hints via the cluster accessor:
await cluster.peer?.enqueueHint('node-3', myPayload);
// ...or directly:
await hhq.enqueue('node-3', myPayload);
```

The `FailureDetector.on('node-recovered')` handler calls `drainHintsFor(nodeId)`
on `PeerMessaging`, which in turn calls `hhq.drain()`. You just enqueue; the
cluster handles delivery.

---

## QueueStore backends

| Backend | Use when |
|---|---|
| `InMemoryQueueStore` (default) | Tests, ephemeral: hints lost on process restart |
| `HintedHandoffTargetLog` | Single-process durable: hints survive restarts; filesystem-backed |
| Custom (e.g. Redis, DynamoDB) | Multi-process / multi-host durable; bring your own `QueueStore` impl |

```typescript
import { HintedHandoffTargetLog } from 'distributed-core';

// Filesystem-backed for single-process durability:
const hhq = new HintedHandoffQueue({
  queueStoreFactory: (id) => new HintedHandoffTargetLog('/data/handoffs', id),
});

// Custom Redis-backed: implement QueueStore<T> interface
class RedisQueueStore<T> implements QueueStore<T> { /* ... */ }
const hhq = new HintedHandoffQueue({
  queueStoreFactory: (id) => new RedisQueueStore(id, redisClient),
});
```

**Default is intentionally in-memory.** Filesystem backends invite production
wiring of a single-process-only tool; choose your durability level explicitly.

---

## Adding backoff and DLQ — RetryBackoffQueue

`RetryBackoffQueue` extends `HintedHandoffQueue` with exponential backoff
and a DLQ destination once `maxRetries` is exceeded:

```typescript
import { RetryBackoffQueue, InMemoryDeadLetterQueue } from 'distributed-core';

const dlq = new InMemoryDeadLetterQueue<unknown>({
  redriveSink: { enqueue: async (env) => hhq.enqueue(env.metadata.targetNodeId, env.body) },
});

const hhq = new RetryBackoffQueue({
  queueStoreFactory: (id) => new InMemoryQueueStore(id),
  maxRetries: 5,            // default
  initialBackoffMs: 200,    // default
  backoffMultiplier: 2,     // default (exponential)
  maxBackoffMs: 60_000,     // default cap
  jitter: 0.2,              // ±20% randomisation (default)
  dlqHandler: async (hint, _reason) => {
    await dlq.put(hint.envelope, {
      lastError: 'max-retries-exceeded',
      failedAtMs: Date.now(),
      totalAttempts: hint.attempts,
    });
  },
});
```

`nack(hintId)` increments `retryCount`. When `retryCount >= maxRetries`, the
hint is passed to `dlqHandler` instead of being re-queued.

---

## Events

```typescript
hhq.on('hint-expired', ({ targetNodeId, hintId }) => {
  // TTL elapsed before drain — metric-increment here
});
hhq.on('queue-full', ({ targetNodeId }) => {
  // maxQueueDepth reached for this target — new enqueue was rejected
  metrics.increment('dc_hhq_queue_full_total', { targetNodeId });
});
```

---

## See also

- `src/messaging/handoff/HintedHandoffQueue.ts` — full API and durability guarantees
- `src/messaging/handoff/RetryBackoffQueue.ts` — backoff + DLQ config
- `docs/patterns/dead-letter-queue.md` — DLQ inspection and redrive after max retries
- `docs/patterns/cluster-setup.md` — passing `hhq` to Cluster.create()
- `docs/patterns/failure-detection.md` — node-recovered event that triggers drain
