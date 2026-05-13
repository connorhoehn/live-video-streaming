/**
 * End-to-end ConsumerGroup composition (T6d / library-expansion-3).
 *
 * Exercises the canonical wire-up:
 *
 *   InMemoryBatchedQueue → asSubscribableQueue() → InMemorySubscriber
 *                                ↘
 *                                 InMemoryConsumerGroup
 *                                    + RangeAssignor (T6a)
 *                                    + InMemoryOffsetStore (T7)
 *                                    + ConsumerGroupMetrics (T12)
 *
 * Verifies:
 *   - join() returns the member's assignment AND the last-committed
 *     offset per assigned partition (resumption via OffsetStore).
 *   - commit() writes through to OffsetStore and updates the
 *     `dc_consumer_group_committed_offset` gauge.
 *   - rebalance bumps `dc_consumer_group_rebalance_count_total` and
 *     refreshes the `dc_consumer_group_members` gauge.
 *   - Eviction-driven rebalances flow through the same metric path.
 *   - The composed Subscriber actually drains the BatchedQueue while
 *     the group is alive.
 */

import {
  InMemoryConsumerGroup,
  RangeAssignor,
  InMemoryOffsetStore,
  ConsumerGroupMetrics,
  CONSUMER_GROUP_METRIC_NAMES,
  InMemoryBatchedQueue,
  InMemorySubscriber,
  type BatchLease,
} from '../../../../src/messaging/queue';
import { wrap } from '../../../../src/messaging/envelope';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

function metricValue(
  registry: MetricsRegistry,
  name: string,
  matchLabels: Record<string, string>,
): number | undefined {
  const snap = registry.getSnapshot();
  for (const m of snap.metrics) {
    if (m.name !== name) continue;
    let ok = true;
    for (const k of Object.keys(matchLabels)) {
      if (m.labels[k] !== matchLabels[k]) { ok = false; break; }
    }
    if (ok && typeof m.value === 'number') return m.value;
  }
  return undefined;
}

describe('ConsumerGroup composition — Queue → Subscriber → ConsumerGroup + OffsetStore + Metrics', () => {
  it('returns last-committed offsets on join, updates metrics on rebalance + commit', async () => {
    const offsetStore = new InMemoryOffsetStore();
    const registry = new MetricsRegistry('test-node');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });

    // Pre-existing committed offsets for two of the three partitions.
    await offsetStore.commit('orders', 'p0', 42);
    await offsetStore.commit('orders', 'p1', 17, 'last-batch');
    // p2 has no prior commit.

    const group = new InMemoryConsumerGroup({
      groupId: 'orders',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      offsetStore,
      metrics,
    });

    // First member takes everything; should get all three offsets.
    const j1 = await group.join({ memberId: 'host-a' });
    expect(j1.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(j1.committedOffsets).toEqual([
      ['p0', 42],
      ['p1', 17],
      ['p2', null],
    ]);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.members, { groupId: 'orders' })).toBe(1);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.rebalanceCountTotal, { groupId: 'orders' })).toBe(1);

    // Second member triggers a rebalance; metrics should reflect it.
    const j2 = await group.join({ memberId: 'host-b' });
    // RangeAssignor: 3 partitions / 2 members → host-a gets 2, host-b gets 1.
    expect(j2.partitions).toEqual(['p2']);
    expect(j2.committedOffsets).toEqual([['p2', null]]);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.members, { groupId: 'orders' })).toBe(2);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.rebalanceCountTotal, { groupId: 'orders' })).toBe(2);

    // host-a commits progress on its assigned p0; OffsetStore + metrics both updated.
    await group.commit('p0', 100, 'after-batch-3');
    expect(await offsetStore.fetch('orders', 'p0')).toMatchObject({ offset: 100, metadata: 'after-batch-3' });
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.committedOffset, { groupId: 'orders', partitionId: 'p0' })).toBe(100);
  });

  it('eviction-driven rebalance counts toward dc_consumer_group_rebalance_count_total', async () => {
    let now = 1_000;
    const registry = new MetricsRegistry('test-node');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'g' });
    const group = new InMemoryConsumerGroup({
      groupId: 'g',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1'],
      sessionTimeoutMs: 50,
      now: () => now,
      metrics,
    });

    await group.join({ memberId: 'a' }); // rebalance 1
    await group.join({ memberId: 'b' }); // rebalance 2

    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.rebalanceCountTotal, { groupId: 'g' })).toBe(2);

    // Evict b by heartbeating only a after the timeout.
    now = 1_500;
    const hb = await group.heartbeat('a');
    expect(hb.evicted).toEqual(['b']); // rebalance 3

    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.rebalanceCountTotal, { groupId: 'g' })).toBe(3);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.members, { groupId: 'g' })).toBe(1);
  });

  it('Queue → Subscriber → ConsumerGroup chain processes messages end-to-end', async () => {
    const queue = new InMemoryBatchedQueue<string>();
    const subscribable = queue.asSubscribableQueue();

    const offsetStore = new InMemoryOffsetStore();
    const registry = new MetricsRegistry('test-node');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'jobs' });
    const group = new InMemoryConsumerGroup({
      groupId: 'jobs',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1'],
      offsetStore,
      metrics,
    });

    const join = await group.join({ memberId: 'worker-1' });
    expect(join.partitions).toEqual(['p0', 'p1']);

    await queue.enqueueBatch([wrap('msg-1'), wrap('msg-2'), wrap('msg-3')]);

    const handled: string[] = [];
    const subscriber = new InMemorySubscriber<string, BatchLease<string>>({
      queue: subscribable,
      handler: async (env) => {
        handled.push(env.body);
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });

    await subscriber.start();
    // Let the worker drain everything.
    const deadline = Date.now() + 1_000;
    while (handled.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await subscriber.stop({ timeoutMs: 500 });

    expect(handled.sort()).toEqual(['msg-1', 'msg-2', 'msg-3']);
    expect(queue.pendingCount()).toBe(0);
    expect(queue.inflightCount()).toBe(0);

    // Group remained healthy; rebalance count = 1 (just the join).
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.rebalanceCountTotal, { groupId: 'jobs' })).toBe(1);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.members, { groupId: 'jobs' })).toBe(1);

    // After processing, worker can commit progress on its assigned partition.
    await group.commit('p0', 3);
    expect((await offsetStore.fetch('jobs', 'p0'))?.offset).toBe(3);
    expect(metricValue(registry, CONSUMER_GROUP_METRIC_NAMES.committedOffset, { groupId: 'jobs', partitionId: 'p0' })).toBe(3);
  });
});
