/**
 * Unit tests for the queue + consumer-group metrics (T12 / library-expansion-3).
 *
 * Coverage (QueueMetrics):
 *   - Construction registers metrics under expected names + queue label
 *   - setDepth / setInflight / setFailed gauges propagate to registry
 *   - setOldestPendingAgeMs maps null → -1 (OLDEST_PENDING_AGE_NONE)
 *   - recordEnqueued / recordCompleted / recordFailed counters bump
 *   - recordFromQueueSummary populates all gauges from a T13 QueueSummary
 *   - multiple queues → separate metric instances (per-label)
 *
 * Coverage (ConsumerGroupMetrics):
 *   - setMembers / recordRebalance work with eager group-level metrics
 *   - setLag / setCommittedOffset lazy-create per-partition gauges
 *   - per-(groupId, partitionId) labels segregate metrics
 *
 * Coverage (Constants):
 *   - Metric name constants match the documented dc_* names
 */

import {
  MetricsRegistry,
} from '../../../../src/monitoring/metrics/MetricsRegistry';
import {
  QueueMetrics,
  ConsumerGroupMetrics,
  QUEUE_METRIC_NAMES,
  CONSUMER_GROUP_METRIC_NAMES,
  OLDEST_PENDING_AGE_NONE,
  summarizeQueue,
  type DLQEntryLike,
  type LeaseLike,
} from '../../../../src/messaging/queue';
import { wrap, type Envelope } from '../../../../src/messaging/envelope/Envelope';

interface JobBody {
  jobId: string;
}

function findSample(
  registry: MetricsRegistry,
  name: string,
  labels: Record<string, string>,
): { value: number } | null {
  const snap = registry.getSnapshot();
  for (const m of snap.metrics) {
    if (m.name !== name) continue;
    let labelMatch = true;
    for (const [k, v] of Object.entries(labels)) {
      if (m.labels[k] !== v) {
        labelMatch = false;
        break;
      }
    }
    if (!labelMatch) continue;
    if (typeof m.value === 'number') return { value: m.value };
  }
  return null;
}

// ---------------------------------------------------------------------------
// QueueMetrics
// ---------------------------------------------------------------------------

describe('QueueMetrics (T12)', () => {
  it('emits dc_queue_* names with the queue label on construction', () => {
    const registry = new MetricsRegistry('node-1');
    new QueueMetrics({ registry, queueName: 'q1' });
    const snap = registry.getSnapshot();
    const names = new Set(snap.metrics.map((m) => m.name));
    expect(names.has('dc_queue_depth')).toBe(true);
    expect(names.has('dc_queue_inflight')).toBe(true);
    expect(names.has('dc_queue_failed')).toBe(true);
    expect(names.has('dc_queue_oldest_pending_age_ms')).toBe(true);
    expect(names.has('dc_queue_throughput_enqueued_total')).toBe(true);
    expect(names.has('dc_queue_throughput_completed_total')).toBe(true);
    expect(names.has('dc_queue_throughput_failed_total')).toBe(true);
    for (const m of snap.metrics) {
      if (m.name.startsWith('dc_queue_')) {
        expect(m.labels.queue).toBe('q1');
      }
    }
  });

  it('setDepth / setInflight / setFailed propagate to gauges', () => {
    const registry = new MetricsRegistry('node-1');
    const qm = new QueueMetrics({ registry, queueName: 'q1' });
    qm.setDepth(7);
    qm.setInflight(3);
    qm.setFailed(2);
    expect(findSample(registry, 'dc_queue_depth', { queue: 'q1' })?.value).toBe(7);
    expect(findSample(registry, 'dc_queue_inflight', { queue: 'q1' })?.value).toBe(3);
    expect(findSample(registry, 'dc_queue_failed', { queue: 'q1' })?.value).toBe(2);
  });

  it('setOldestPendingAgeMs maps null → -1', () => {
    const registry = new MetricsRegistry('node-1');
    const qm = new QueueMetrics({ registry, queueName: 'q1' });
    qm.setOldestPendingAgeMs(1_500);
    expect(
      findSample(registry, 'dc_queue_oldest_pending_age_ms', { queue: 'q1' })?.value,
    ).toBe(1_500);
    qm.setOldestPendingAgeMs(null);
    expect(
      findSample(registry, 'dc_queue_oldest_pending_age_ms', { queue: 'q1' })?.value,
    ).toBe(OLDEST_PENDING_AGE_NONE);
    expect(OLDEST_PENDING_AGE_NONE).toBe(-1);
  });

  it('counters bump on record* calls', () => {
    const registry = new MetricsRegistry('node-1');
    const qm = new QueueMetrics({ registry, queueName: 'q1' });
    qm.recordEnqueued(3);
    qm.recordEnqueued(); // default 1
    qm.recordCompleted(2);
    qm.recordFailed();
    expect(
      findSample(registry, 'dc_queue_throughput_enqueued_total', { queue: 'q1' })?.value,
    ).toBe(4);
    expect(
      findSample(registry, 'dc_queue_throughput_completed_total', { queue: 'q1' })?.value,
    ).toBe(2);
    expect(
      findSample(registry, 'dc_queue_throughput_failed_total', { queue: 'q1' })?.value,
    ).toBe(1);
  });

  it('recordFromQueueSummary populates all gauges from a T13 QueueSummary', () => {
    const registry = new MetricsRegistry('node-1');
    const qm = new QueueMetrics({ registry, queueName: 'q1' });

    const env = (id: string, enqueuedAtMs: number): Envelope<JobBody> =>
      wrap({ jobId: id }, { id, now: () => enqueuedAtMs });
    const lease = (id: string, leasedAtMs: number): LeaseLike<JobBody> => ({
      envelope: env(id, leasedAtMs),
      workerId: `w-${id}`,
      leasedAtMs,
      leaseExpiresAtMs: leasedAtMs + 1_000,
    });
    const dlq = (id: string, failedAtMs: number): DLQEntryLike<JobBody> => ({
      envelope: env(id, failedAtMs - 100),
      lastError: 'TimeoutError: x',
      failedAtMs,
      totalAttempts: 3,
    });

    const summary = summarizeQueue<JobBody, LeaseLike<JobBody>, DLQEntryLike<JobBody>>({
      pending: [env('p1', 1_000), env('p2', 500)],
      inflight: [lease('i1', 2_000)],
      dlq: [dlq('d1', 200)],
      nowMs: 5_000,
    });

    qm.recordFromQueueSummary(summary);
    expect(findSample(registry, 'dc_queue_depth', { queue: 'q1' })?.value).toBe(2);
    expect(findSample(registry, 'dc_queue_inflight', { queue: 'q1' })?.value).toBe(1);
    expect(findSample(registry, 'dc_queue_failed', { queue: 'q1' })?.value).toBe(1);
    expect(
      findSample(registry, 'dc_queue_oldest_pending_age_ms', { queue: 'q1' })?.value,
    ).toBe(4_500); // nowMs 5_000 - oldest enqueuedAtMs 500
  });

  it('multiple queues register separate metric instances', () => {
    const registry = new MetricsRegistry('node-1');
    const qm1 = new QueueMetrics({ registry, queueName: 'q1' });
    const qm2 = new QueueMetrics({ registry, queueName: 'q2' });
    qm1.setDepth(10);
    qm2.setDepth(20);
    expect(findSample(registry, 'dc_queue_depth', { queue: 'q1' })?.value).toBe(10);
    expect(findSample(registry, 'dc_queue_depth', { queue: 'q2' })?.value).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// ConsumerGroupMetrics
// ---------------------------------------------------------------------------

describe('ConsumerGroupMetrics (T12)', () => {
  it('eagerly registers group-level metrics', () => {
    const registry = new MetricsRegistry('node-1');
    new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const snap = registry.getSnapshot();
    const names = new Set(snap.metrics.map((m) => m.name));
    expect(names.has('dc_consumer_group_members')).toBe(true);
    expect(names.has('dc_consumer_group_rebalance_count_total')).toBe(true);
  });

  it('setMembers / recordRebalance flow through', () => {
    const registry = new MetricsRegistry('node-1');
    const cgm = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    cgm.setMembers(5);
    cgm.recordRebalance();
    cgm.recordRebalance(2);
    expect(
      findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value,
    ).toBe(5);
    expect(
      findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })
        ?.value,
    ).toBe(3);
  });

  it('setLag lazy-creates per-partition gauges with correct labels', () => {
    const registry = new MetricsRegistry('node-1');
    const cgm = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    cgm.setLag('p-0', 100);
    cgm.setLag('p-1', 250);
    expect(
      findSample(registry, 'dc_consumer_group_lag', { groupId: 'g1', partitionId: 'p-0' })
        ?.value,
    ).toBe(100);
    expect(
      findSample(registry, 'dc_consumer_group_lag', { groupId: 'g1', partitionId: 'p-1' })
        ?.value,
    ).toBe(250);
  });

  it('setCommittedOffset lazy-creates per-partition gauges', () => {
    const registry = new MetricsRegistry('node-1');
    const cgm = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    cgm.setCommittedOffset('p-0', 999);
    expect(
      findSample(registry, 'dc_consumer_group_committed_offset', {
        groupId: 'g1',
        partitionId: 'p-0',
      })?.value,
    ).toBe(999);
  });

  it('multiple groups register separate metric instances', () => {
    const registry = new MetricsRegistry('node-1');
    const a = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const b = new ConsumerGroupMetrics({ registry, groupId: 'g2' });
    a.setMembers(3);
    b.setMembers(7);
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(3);
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g2' })?.value).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// Metric name constants
// ---------------------------------------------------------------------------

describe('T12 metric name constants', () => {
  it('match the documented dc_queue_* names', () => {
    expect(QUEUE_METRIC_NAMES.depth).toBe('dc_queue_depth');
    expect(QUEUE_METRIC_NAMES.inflight).toBe('dc_queue_inflight');
    expect(QUEUE_METRIC_NAMES.failed).toBe('dc_queue_failed');
    expect(QUEUE_METRIC_NAMES.oldestPendingAgeMs).toBe('dc_queue_oldest_pending_age_ms');
    expect(QUEUE_METRIC_NAMES.enqueuedTotal).toBe('dc_queue_throughput_enqueued_total');
    expect(QUEUE_METRIC_NAMES.completedTotal).toBe('dc_queue_throughput_completed_total');
    expect(QUEUE_METRIC_NAMES.failedTotal).toBe('dc_queue_throughput_failed_total');
  });

  it('match the documented dc_consumer_group_* names', () => {
    expect(CONSUMER_GROUP_METRIC_NAMES.lag).toBe('dc_consumer_group_lag');
    expect(CONSUMER_GROUP_METRIC_NAMES.committedOffset).toBe('dc_consumer_group_committed_offset');
    expect(CONSUMER_GROUP_METRIC_NAMES.members).toBe('dc_consumer_group_members');
    expect(CONSUMER_GROUP_METRIC_NAMES.rebalanceCountTotal).toBe(
      'dc_consumer_group_rebalance_count_total',
    );
  });
});
