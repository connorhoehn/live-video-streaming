# Queue Admin

Use `InMemoryQueueAdmin` for SQS/Kafka-style queue lifecycle management:
create, describe, alter config, and delete queues — with optional lifecycle
hooks to wire in the underlying state machine, metrics cleanup, and
graceful drain before deletion.

## When to use

| Scenario | Guidance |
|---|---|
| Multi-tenant: one queue per tenant | Create on tenant signup; delete (drain) on tenant offboard |
| Pipeline config: queues per stage | Alter `maxAttempts` or `dlqTarget` at runtime without restart |
| Ops: inspect queue config | `describe()` / `list()` for a `/admin/queues` endpoint |
| Rolling delete: drain in-flight first | `delete({ mode: 'drain', drainTimeoutMs: 30_000 })` |

## Setup

```ts
import { InMemoryQueueAdmin } from 'distributed-core';

const admin = new InMemoryQueueAdmin({
  lifecycle: {
    onCreate: async (name, config) => {
      // Allocate the backing state machine, register with ResourceRegistry, etc.
      await queueFactory.create(name, config);
    },
    onAlter: async (name, config) => {
      await queueFactory.reconfigure(name, config);
    },
    onDelete: async (name, _mode) => {
      await queueFactory.destroy(name);
    },
    drain: async (name, timeoutMs) => {
      // Compose T10 PauseControl + T11 InflightTracker drain helper
      return drainQueue(name, { timeoutMs });
    },
  },
});
```

`QueueLifecycle` hooks are optional — omit them if you only need the
descriptor registry (useful for testing or single-queue setups).

## Creating queues

```ts
const result = await admin.create('order-processing', {
  visibilityTimeoutMs: 30_000, // lease window per message
  maxAttempts: 5,              // before routing to DLQ
  dlqTarget: 'order-dlq',     // consumer interprets this name
  fifo: true,                  // ordered per groupId
  retentionMs: 7 * 24 * 60 * 60 * 1000, // 7-day retention
});

result.existed // → false (first create), true (already present)
```

`create` is idempotent — calling it twice with the same name returns
`{ existed: true }` and leaves the existing config untouched. Use `alter`
to change a live queue's config.

## Describing and listing

```ts
const descriptor = await admin.describe('order-processing');
// → { name, config, createdAtMs, updatedAtMs } or null

const all = await admin.list();
// → ReadonlyArray<QueueDescriptor> in insertion order
```

Expose in an admin endpoint (`app.get('/admin/queues', ...)`) so ops can
inspect live queue config without grepping config files.

## Altering config

`alter` does a shallow merge — only fields you pass are updated:

```ts
await admin.alter('order-processing', {
  maxAttempts: 10,     // increase retry budget
  dlqTarget: 'order-dlq-v2', // redirect DLQ
  // visibilityTimeoutMs unchanged
});
```

Returns the updated `QueueDescriptor`, or `null` if the queue doesn't exist.
The `onAlter` lifecycle hook fires after the descriptor is updated so you can
propagate changes to the backing state machine.

## Deleting queues

### Purge (immediate)

```ts
await admin.delete('scratch-queue', { mode: 'purge' });
// Descriptor removed immediately; no drain wait
```

### Drain-then-delete

```ts
const result = await admin.delete('order-processing', {
  mode: 'drain',
  drainTimeoutMs: 30_000, // budget must be set when mode='drain'
});

result.drainOutcome // → 'drained' | 'timed-out'
```

With `mode: 'drain'`, the `drain` lifecycle hook fires first. Implement it
using the standard `drain()` helper (see `docs/patterns/k8s-prestop-drain.md`):

```ts
drain: async (name, timeoutMs) => {
  const queue = queueFactory.get(name);
  const result = await drain({
    pausable: queue.pauseControl,
    inflight: queue.inflightTracker,
    timeoutMs,
  });
  return result.kind; // 'drained' | 'timed-out'
},
```

If no `drain` hook is supplied, `mode: 'drain'` behaves like `mode: 'purge'`
— the descriptor is removed immediately.

## Full QueueConfig reference

| Field | Type | Default | Notes |
|---|---|---|---|
| `visibilityTimeoutMs` | number | queue default | Lease window per message |
| `maxAttempts` | number | queue default | Before routing to `dlqTarget` |
| `dlqTarget` | string | — | DLQ queue name (consumer interprets) |
| `retentionMs` | number | — | Message retention window |
| `fifo` | boolean | false | Ordered delivery per `groupId` |
| `contentBasedDedup` | boolean | false | Body-hash dedup (FIFO queues) |
| `delaySecondsDefault` | number | 0 | Default per-message delay |

## Operational notes

- **Descriptors only.** `QueueAdmin` manages the *descriptor* (config +
  timestamps). The backing state machine (inflight tracking, DLQ, metrics)
  is the consumer's responsibility via `QueueLifecycle` hooks.
- **Thread safety.** `InMemoryQueueAdmin` is single-threaded (Node.js event
  loop). For cluster-wide admin operations, back it with a Raft state machine
  that proposes `CREATE` / `DELETE` commands.
- **delete returns `{ existed: false }`** when the name is unknown — it does
  not throw, mirroring SQS `DeleteQueue` semantics.
