# Queue Metrics

Use `QueueMetrics` and `ConsumerGroupMetrics` to wire the canonical
`dc_queue_*` and `dc_consumer_group_*` Prometheus metrics into any queue or
consumer-group implementation. These two classes emit the standard metric
names so dashboards and alerts work out of the box without custom naming.

## Metric reference

### Per-queue (`QueueMetrics`)

| Metric | Type | Meaning |
|---|---|---|
| `dc_queue_depth{queue}` | Gauge | Pending (not yet leased) messages |
| `dc_queue_inflight{queue}` | Gauge | Currently-leased (in-flight) messages |
| `dc_queue_failed{queue}` | Gauge | Dead-letter count |
| `dc_queue_oldest_pending_age_ms{queue}` | Gauge | Age of oldest pending msg (-1 when empty) |
| `dc_queue_throughput_enqueued_total{queue}` | Counter | Messages enqueued |
| `dc_queue_throughput_completed_total{queue}` | Counter | Messages completed |
| `dc_queue_throughput_failed_total{queue}` | Counter | Messages moved to DLQ |

### Per-consumer-group (`ConsumerGroupMetrics`)

| Metric | Type | Meaning |
|---|---|---|
| `dc_consumer_group_lag{groupId, partitionId}` | Gauge | Unread messages behind end-of-log |
| `dc_consumer_group_committed_offset{groupId, partitionId}` | Gauge | Last committed offset |
| `dc_consumer_group_members{groupId}` | Gauge | Active member count |
| `dc_consumer_group_rebalance_count_total{groupId}` | Counter | Rebalance events |

## Queue metrics setup

```ts
import { MetricsRegistry, QueueMetrics } from 'distributed-core';

const registry = new MetricsRegistry(nodeId, { namespace: 'dc' });

// One QueueMetrics instance per named queue — NOT per message or per request
const jobQueueMetrics = new QueueMetrics({
  registry,
  queueName: 'job-queue', // → dc_queue_depth{queue="job-queue"} etc.
});
```

**Cardinality warning:** `queueName` becomes a Prometheus label. Use a small,
bounded set of named queues. Creating one `QueueMetrics` per request or per
ad-hoc queue will explode cardinality in Prometheus.

## Emitting events

```ts
// On enqueue
jobQueueMetrics.recordEnqueued();      // counter +1

// On successful completion
jobQueueMetrics.recordCompleted();     // counter +1

// On DLQ entry
jobQueueMetrics.recordFailed();        // counter +1

// Update gauges (call on a tick or after each state mutation)
jobQueueMetrics.setDepth(queue.pendingCount());
jobQueueMetrics.setInflight(inflight.count());
jobQueueMetrics.setFailed(dlq.size());
jobQueueMetrics.setOldestPendingAgeMs(queue.oldestPendingAgeMs()); // null = -1
```

## Auto-populate from Inspector

If you already use `Inspector.summarizeQueue()` (T13), pass the summary
directly — it wires depth/inflight/failed/oldest in one call:

```ts
import { summarizeQueue } from 'distributed-core';

const summary = summarizeQueue({ queue, inflight, dlq, now: Date.now });
jobQueueMetrics.recordFromQueueSummary(summary);
```

## Consumer-group metrics setup

```ts
import { ConsumerGroupMetrics } from 'distributed-core';

const groupMetrics = new ConsumerGroupMetrics({
  registry,
  groupId: 'workers', // → dc_consumer_group_lag{groupId="workers"} etc.
});
```

`InMemoryConsumerGroup` auto-populates `members` and `rebalance_count_total`
when you pass `metrics` at construction. `committed_offset` is auto-set at
join time; for live per-commit tracking, wrap your `OffsetStore` in
`MeteredOffsetStore`.

## Lag computation — caller-driven

`setLag` is not auto-populated because lag requires `endOfLog`, which lives
on the queue, not the consumer group:

```ts
// In your worker's main loop, after each successful read:
const endOfLog = queue.highWaterMark();         // total enqueued count
const lastRead = await offsetStore.fetch(groupId, partitionId);
const lag = endOfLog - (lastRead?.offset ?? 0);
groupMetrics.setLag(partitionId, lag);
groupMetrics.setCommittedOffset(partitionId, lastRead?.offset ?? 0);
```

Call this on every heartbeat tick or after every batch process, not after
every individual message — sampling once per second is sufficient for most
dashboards.

## Periodic refresh loop

```ts
// Wire both QueueMetrics and ConsumerGroupMetrics in one sweep
async function metricsRefreshLoop(intervalMs = 5_000) {
  while (running) {
    await sleep(intervalMs);

    const summary = summarizeQueue({ queue, inflight, dlq, now: Date.now });
    jobQueueMetrics.recordFromQueueSummary(summary);

    for (const partitionId of group.assignedPartitions()) {
      const lag = queue.highWaterMark(partitionId) - (committedOffset(partitionId) ?? 0);
      groupMetrics.setLag(partitionId, lag);
    }
  }
}
```

## Operational notes

- **Single registry instance.** Pass the same `MetricsRegistry` to every
  `QueueMetrics` and `ConsumerGroupMetrics` so a single `/metrics` scrape
  captures everything. See `docs/patterns/metrics.md` for registry setup.
- **`dc_queue_oldest_pending_age_ms = -1`** means the queue is empty. Alert
  on values > 0 with a threshold to catch stuck messages.
- **Per-partition lag cardinality.** Each unique `partitionId` creates a new
  gauge. For clusters with many partitions, consider rolling up to max-lag
  per group if per-partition granularity isn't needed.
