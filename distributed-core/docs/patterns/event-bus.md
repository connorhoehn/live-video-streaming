# Pattern: EventBus

**Primitives:** `EventBus`, `EventBusFactory`, `BusEvent`, `PublicBusEvent`

**When to use:** You need typed, topic-based event fan-out within a
single process (or across a cluster via PubSub) with optional WAL
durability — so subscribers that crash and restart can replay missed
events from the last checkpoint rather than starting cold.

Use `EventBus` over raw PubSub when:
- You want typed event envelopes (`BusEvent<T>`) rather than raw payloads.
- Subscribers need replay-from-checkpoint on restart.
- You need WAL-backed durability without wiring a full queue.

---

## Standalone (single process)

`EventBusFactory.createLocal()` wires an in-memory PubSub stub — no
cluster, transport, or Redis required.

```typescript
import { EventBusFactory } from 'distributed-core';

// Define your event map for type safety
interface AppEvents {
  'user.created': { userId: string; email: string };
  'order.placed': { orderId: string; amount: number };
}

const bus = EventBusFactory.createLocal<AppEvents>('node-1', {
  topic: 'app-events',
  walFilePath: '/data/events.wal',  // omit for ephemeral (no persistence)
  walSyncIntervalMs: 500,           // WAL flush interval (default: 1000ms)
  metrics,                          // optional MetricsRegistry
  autoCompactIntervalMs: 3_600_000, // auto-compact every hour (optional)
  autoCompactOptions: { keepLastNPerType: 500 },
});

await bus.start();

// Publish
const event = await bus.publish('user.created', { userId: 'u1', email: 'a@b.com' });
// event.id, event.version, event.timestamp, event.sourceNodeId, event.type, event.payload

// Subscribe (ephemeral — no replay on restart)
const subId = bus.subscribe('user.created', async (event) => {
  console.log(event.payload.email);
});

// All-events catch-all
const allId = bus.subscribeAll(async (event) => {
  metrics.increment('events.received', { type: event.type });
});

bus.unsubscribe(subId);
await bus.stop();
```

---

## BusEvent vs PublicBusEvent

`BusEvent<T>` is the internal routing envelope — it includes fields
consumers should not depend on (`id`, `sourceNodeId`, `v`).
`PublicBusEvent<T>` is the stable, consumer-safe shape for API
boundaries (HTTP webhooks, WebSocket fan-out, audit logs):

```typescript
import type { BusEvent, PublicBusEvent } from 'distributed-core';

// WRONG: exposing BusEvent directly at an API boundary
app.get('/events', (req, res) => {
  res.json(events as BusEvent[]);         // leaks id, sourceNodeId, v
});

// CORRECT: project to PublicBusEvent before sending out
function toPublic<T>(e: BusEvent<T>): PublicBusEvent<T> {
  return {
    type: e.type,
    payload: e.payload,
    timestamp: e.timestamp,
    at: new Date(e.timestamp).toISOString(),
    version: e.version,
  };
}
app.get('/events', (req, res) => {
  res.json(events.map(toPublic));
});
```

`PublicBusEvent` is stable; `BusEvent` internals may change across
library minor versions.

---

## Durable subscriptions — resume from checkpoint

`subscribeDurable()` replays WAL events from the last stored checkpoint
before switching to live delivery. Subscribers survive restarts without
missing events:

```typescript
import { EventBusFactory } from 'distributed-core';

// Minimal checkpoint store — implement CheckpointStore<{version: number}>
// backed by any persistent KV (Redis, SQLite, file).
const checkpoints = new MyCheckpointStore();

await bus.start();

const subId = await bus.subscribeDurable(
  'order.placed',
  async (event) => {
    await processOrder(event.payload);
  },
  {
    checkpointStore: checkpoints,
    checkpointKey: 'order-processor-v1',
    checkpointEveryN: 10,  // checkpoint after every 10 processed events
  },
);

// On restart:
// 1. bus.start() replays WAL entries from (checkpoint.version + 1).
// 2. Handler is called for each replayed event (same as live delivery).
// 3. Live delivery resumes from the current head.
// Missed events since last checkpoint are never skipped.
```

Dead-letter handler for processing failures (doesn't block live delivery):

```typescript
const bus = EventBusFactory.createLocal<AppEvents>('node-1', {
  topic: 'app-events',
  walFilePath: '/data/events.wal',
  deadLetterHandler: (event, err) => {
    logger.error({ event: event.id, err }, 'event handler failed');
    dlq.put(event);
  },
});
```

---

## Manual replay

Replay WAL events outside of a subscription — useful for rebuilding
read models or reprocessing a time window:

```typescript
// Pull-style: awaits all entries matching fromVersion
await bus.replay(fromVersion, async (event) => {
  if (event.type === 'order.placed') {
    await rebuildOrderSummary(event.payload as AppEvents['order.placed']);
  }
});

// Push-style: async iterable for lazy / streaming consumers
for await (const event of bus.replayStream(fromVersion)) {
  await rebuildIndex(event);
}
```

`fromVersion` is the monotonic `event.version` counter — not a timestamp.
Pass `0` to replay from the beginning.

---

## WAL compaction

Without compaction the WAL grows unbounded. `compact()` rewrites it to
keep only the last N events per event type:

```typescript
const result = await bus.compact({
  keepLastNPerType: 500,  // default 100
});
// result.entriesBefore — WAL entries scanned
// result.entriesAfter  — WAL entries kept
// result.freedBytes    — bytes reclaimed (approximate)
```

Or let the bus compact itself on a timer:

```typescript
const bus = EventBusFactory.createLocal<AppEvents>('node-1', {
  topic: 'app-events',
  walFilePath: '/data/events.wal',
  autoCompactIntervalMs: 3_600_000,          // every hour
  autoCompactOptions: { keepLastNPerType: 200 },
});
```

Compaction is safe to call while the bus is running — in-flight
`publish()` calls await the compaction's close→reopen window and
do not lose events.

---

## Cluster-wide fan-out (multi-node)

For cross-node delivery, construct `EventBus` directly with a
`PubSubManager` from your `Cluster`:

```typescript
import { EventBus } from 'distributed-core';

// After cluster.start():
const bus = new EventBus<AppEvents>(
  cluster.pubsub,       // PubSubManager — Redis-backed in prod
  cluster.nodeId,
  {
    topic: 'app-events',
    walFilePath: `/data/events-${cluster.nodeId}.wal`,  // per-node WAL
    metrics,
  }
);
await bus.start();

// publish() broadcasts to all nodes subscribed to 'app-events'.
// All subscriber instances (this node + peers) receive the event.
```

Each node maintains its own WAL file — replay is local-only, not
cluster-synced. For cluster-wide replay use the `Replayer` pattern
instead: `docs/patterns/replayer.md`.

---

## See also

- `src/messaging/EventBus.ts` — full API, delivery semantics, WAL durability notes
- `src/messaging/EventBusFactory.ts` — standalone local factory
- `docs/patterns/replayer.md` — CQRS read-model replay from offset
- `docs/patterns/subscriber.md` — queue-based subscribe with leases and auto-ack
- `docs/patterns/dead-letter-queue.md` — DLQ for events that fail repeatedly
- `docs/patterns/cluster-setup.md` — cluster.pubsub for cross-node PubSubManager
