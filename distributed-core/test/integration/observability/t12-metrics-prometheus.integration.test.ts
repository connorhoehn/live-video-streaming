/**
 * Integration coverage for T12 dc_* metrics flowing through formatPrometheus.
 *
 * Backstops the cross-repo `dc_*` metric-prefix contract owned by this
 * repo. Unit tests for `formatPrometheus` cover synthetic counters /
 * gauges / histograms; unit tests for `QueueMetrics` /
 * `ConsumerGroupMetrics` cover the registry round-trip. Until this
 * file landed, nothing exercised the *combined* path: real T12
 * metric emitters → MetricsRegistry → formatPrometheus → text body.
 *
 * What we want pinned:
 *   1. The documented metric names render verbatim (no surprise mangling
 *      since they are already underscore-only).
 *   2. Multiple label-variants of the same metric name share ONE
 *      `# TYPE` header — the Prometheus exposition rule that, if broken,
 *      causes scrape parsers to drop families.
 *   3. Per-(groupId, partitionId) cardinality on lag / committed_offset
 *      renders as separate sample lines under one TYPE header.
 *   4. The `description` arguments passed by `QueueMetrics` /
 *      `ConsumerGroupMetrics` constructors propagate as `# HELP` lines.
 *   5. The `OLDEST_PENDING_AGE_NONE` sentinel (-1) renders as a real
 *      gauge value, not omitted.
 */

import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { formatPrometheus } from '../../../src/monitoring/metrics/PrometheusExporter';
import {
  QueueMetrics,
  ConsumerGroupMetrics,
  QUEUE_METRIC_NAMES,
  CONSUMER_GROUP_METRIC_NAMES,
  OLDEST_PENDING_AGE_NONE,
} from '../../../src/messaging/queue';

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count++;
    from = idx + needle.length;
  }
}

describe('T12 metrics → formatPrometheus integration', () => {
  function buildRepresentativeScenario(): { registry: MetricsRegistry; output: string } {
    const registry = new MetricsRegistry('node-1');

    // Two queues, distinct labels but same metric names.
    const ordersQ = new QueueMetrics({ registry, queueName: 'orders' });
    const paymentsQ = new QueueMetrics({ registry, queueName: 'payments' });

    ordersQ.setDepth(7);
    ordersQ.setInflight(2);
    ordersQ.setFailed(0);
    ordersQ.setOldestPendingAgeMs(1500);
    ordersQ.recordEnqueued(10);
    ordersQ.recordCompleted(8);
    ordersQ.recordFailed(0);

    paymentsQ.setDepth(0);
    paymentsQ.setInflight(0);
    paymentsQ.setFailed(3);
    paymentsQ.setOldestPendingAgeMs(null); // sentinel path
    paymentsQ.recordEnqueued(5);
    paymentsQ.recordCompleted(2);
    paymentsQ.recordFailed(3);

    // One consumer group with three partitions, plus a second group
    // sharing the rebalance/members metric names.
    const ordersGroup = new ConsumerGroupMetrics({ registry, groupId: 'orders-workers' });
    ordersGroup.setMembers(3);
    ordersGroup.recordRebalance(2);
    ordersGroup.setLag('p0', 12);
    ordersGroup.setLag('p1', 0);
    ordersGroup.setLag('p2', 99);
    ordersGroup.setCommittedOffset('p0', 1004);
    ordersGroup.setCommittedOffset('p1', 1100);
    ordersGroup.setCommittedOffset('p2', 950);

    const paymentsGroup = new ConsumerGroupMetrics({ registry, groupId: 'payments-workers' });
    paymentsGroup.setMembers(1);
    paymentsGroup.recordRebalance(0); // exercise zero-counter
    paymentsGroup.setLag('p0', 0);
    paymentsGroup.setCommittedOffset('p0', 42);

    const output = formatPrometheus(registry.getSnapshot());
    return { registry, output };
  }

  describe('metric names render verbatim', () => {
    it('emits every documented dc_queue_* name', () => {
      const { output } = buildRepresentativeScenario();
      for (const name of Object.values(QUEUE_METRIC_NAMES)) {
        expect(output).toContain(name);
      }
    });

    it('emits every documented dc_consumer_group_* name', () => {
      const { output } = buildRepresentativeScenario();
      for (const name of Object.values(CONSUMER_GROUP_METRIC_NAMES)) {
        expect(output).toContain(name);
      }
    });

    it('does not introduce dotted name variants', () => {
      const { output } = buildRepresentativeScenario();
      expect(output).not.toMatch(/dc_queue\.[a-z]/);
      expect(output).not.toMatch(/dc_consumer_group\.[a-z]/);
    });
  });

  describe('multi-label-variant grouping (one TYPE header per name)', () => {
    it('two queues sharing dc_queue_depth produce ONE TYPE header', () => {
      const { output } = buildRepresentativeScenario();
      expect(countOccurrences(output, '# TYPE dc_queue_depth gauge')).toBe(1);
      expect(output).toMatch(/dc_queue_depth\{queue="orders"\}\s+7\s+\d+/);
      expect(output).toMatch(/dc_queue_depth\{queue="payments"\}\s+0\s+\d+/);
    });

    it('two groups sharing dc_consumer_group_members produce ONE TYPE header', () => {
      const { output } = buildRepresentativeScenario();
      expect(countOccurrences(output, '# TYPE dc_consumer_group_members gauge')).toBe(1);
      expect(output).toMatch(/dc_consumer_group_members\{groupId="orders-workers"\}\s+3\s+\d+/);
      expect(output).toMatch(/dc_consumer_group_members\{groupId="payments-workers"\}\s+1\s+\d+/);
    });

    it('two queues sharing dc_queue_throughput_enqueued_total produce ONE counter TYPE header', () => {
      const { output } = buildRepresentativeScenario();
      expect(
        countOccurrences(output, '# TYPE dc_queue_throughput_enqueued_total counter'),
      ).toBe(1);
      expect(output).toMatch(/dc_queue_throughput_enqueued_total\{queue="orders"\}\s+10\s+\d+/);
      expect(output).toMatch(/dc_queue_throughput_enqueued_total\{queue="payments"\}\s+5\s+\d+/);
    });
  });

  describe('per-(groupId, partitionId) cardinality', () => {
    it('orders-workers lag emits one TYPE header and three sample lines', () => {
      const { output } = buildRepresentativeScenario();
      expect(countOccurrences(output, '# TYPE dc_consumer_group_lag gauge')).toBe(1);
      // Both groups contribute: orders-workers x3 partitions + payments-workers x1.
      expect(output).toMatch(/dc_consumer_group_lag\{groupId="orders-workers",partitionId="p0"\}\s+12/);
      expect(output).toMatch(/dc_consumer_group_lag\{groupId="orders-workers",partitionId="p1"\}\s+0/);
      expect(output).toMatch(/dc_consumer_group_lag\{groupId="orders-workers",partitionId="p2"\}\s+99/);
      expect(output).toMatch(/dc_consumer_group_lag\{groupId="payments-workers",partitionId="p0"\}\s+0/);
    });

    it('committed_offset uses the same label segregation', () => {
      const { output } = buildRepresentativeScenario();
      expect(countOccurrences(output, '# TYPE dc_consumer_group_committed_offset gauge')).toBe(1);
      expect(output).toMatch(/dc_consumer_group_committed_offset\{groupId="orders-workers",partitionId="p0"\}\s+1004/);
      expect(output).toMatch(/dc_consumer_group_committed_offset\{groupId="orders-workers",partitionId="p2"\}\s+950/);
      expect(output).toMatch(/dc_consumer_group_committed_offset\{groupId="payments-workers",partitionId="p0"\}\s+42/);
    });
  });

  describe('# HELP propagation from constructor description', () => {
    it('queue gauges carry the documented HELP text', () => {
      const { output } = buildRepresentativeScenario();
      expect(output).toContain('# HELP dc_queue_depth Pending message count');
      expect(output).toContain('# HELP dc_queue_inflight In-flight (leased) message count');
      expect(output).toContain('# HELP dc_queue_failed DLQ entry count');
      expect(output).toContain(
        '# HELP dc_queue_oldest_pending_age_ms Age of oldest pending message in ms (-1 when empty)',
      );
    });

    it('consumer-group metrics carry the documented HELP text', () => {
      const { output } = buildRepresentativeScenario();
      expect(output).toContain('# HELP dc_consumer_group_members Active members in the consumer group');
      expect(output).toContain(
        '# HELP dc_consumer_group_rebalance_count_total Total rebalance events for the consumer group',
      );
      expect(output).toContain(
        '# HELP dc_consumer_group_lag Consumer-group lag in messages (end-of-log - committed)',
      );
      expect(output).toContain(
        '# HELP dc_consumer_group_committed_offset Last-committed offset for the partition in the group',
      );
    });

    it('emits exactly one HELP line per metric family even with multiple label variants', () => {
      const { output } = buildRepresentativeScenario();
      expect(countOccurrences(output, '# HELP dc_queue_depth')).toBe(1);
      expect(countOccurrences(output, '# HELP dc_consumer_group_members')).toBe(1);
      expect(countOccurrences(output, '# HELP dc_consumer_group_lag')).toBe(1);
    });
  });

  describe('sentinel + zero-value rendering', () => {
    it('OLDEST_PENDING_AGE_NONE renders as a real -1 gauge value', () => {
      const { output } = buildRepresentativeScenario();
      expect(OLDEST_PENDING_AGE_NONE).toBe(-1);
      expect(output).toMatch(/dc_queue_oldest_pending_age_ms\{queue="payments"\}\s+-1\s+\d+/);
      expect(output).toMatch(/dc_queue_oldest_pending_age_ms\{queue="orders"\}\s+1500\s+\d+/);
    });

    it('a counter incremented by zero still emits its sample line', () => {
      const { output } = buildRepresentativeScenario();
      expect(output).toMatch(
        /dc_consumer_group_rebalance_count_total\{groupId="payments-workers"\}\s+0\s+\d+/,
      );
    });
  });
});
