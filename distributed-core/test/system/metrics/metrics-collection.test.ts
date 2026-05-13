import { describe, it, expect } from '@jest/globals';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { formatPrometheus } from '../../../src/monitoring/metrics/PrometheusExporter';

describe('Metrics Collection Integration', () => {
  describe('cluster metrics', () => {
    it('should track cluster size metrics', () => {
      const registry = new MetricsRegistry('node-1');
      const clusterSize = registry.gauge('cluster.size');
      clusterSize.set(3);
      clusterSize.inc();

      const snap = registry.getSnapshot();
      const sample = snap.metrics.find((m) => m.name === 'cluster.size');
      expect(sample).toBeDefined();
      expect(sample!.type).toBe('gauge');
      expect(sample!.value).toBe(4);
    });

    it('should track gossip round metrics', () => {
      const registry = new MetricsRegistry('node-1');
      const rounds = registry.counter('gossip.rounds');
      rounds.inc();
      rounds.inc(4);

      const snap = registry.getSnapshot();
      const sample = snap.metrics.find((m) => m.name === 'gossip.rounds');
      expect(sample).toBeDefined();
      expect(sample!.type).toBe('counter');
      expect(sample!.value).toBe(5);
    });

    it('should track failure detection metrics', () => {
      const registry = new MetricsRegistry('node-1');
      const suspected = registry.counter('failure.suspected', { peer: 'node-2' });
      const confirmed = registry.counter('failure.confirmed', { peer: 'node-2' });
      suspected.inc();
      suspected.inc();
      confirmed.inc();

      const snap = registry.getSnapshot();
      const suspectedSample = snap.metrics.find(
        (m) => m.name === 'failure.suspected' && m.labels.peer === 'node-2',
      );
      const confirmedSample = snap.metrics.find(
        (m) => m.name === 'failure.confirmed' && m.labels.peer === 'node-2',
      );
      expect(suspectedSample!.value).toBe(2);
      expect(confirmedSample!.value).toBe(1);
    });
  });

  describe('performance metrics', () => {
    it('should track message throughput', () => {
      const registry = new MetricsRegistry('node-1');
      const sent = registry.counter('messages.sent');
      const received = registry.counter('messages.received');

      for (let i = 0; i < 100; i++) sent.inc();
      for (let i = 0; i < 95; i++) received.inc();

      expect(sent.get()).toBe(100);
      expect(received.get()).toBe(95);
    });

    it('should track latency metrics', () => {
      const registry = new MetricsRegistry('node-1');
      const latency = registry.histogram('message.latency.ms');

      for (const v of [5, 10, 20, 30, 50, 80, 120, 200]) {
        latency.observe(v);
      }
      const snap = latency.getSnapshot();
      expect(snap.count).toBe(8);
      expect(snap.min).toBe(5);
      expect(snap.max).toBe(200);
      expect(snap.p50).toBeGreaterThanOrEqual(20);
      expect(snap.p99).toBe(200);
    });

    it('should track resource usage', () => {
      const registry = new MetricsRegistry('node-1');
      const memBytes = registry.gauge('memory.bytes');
      memBytes.set(1024 * 1024);
      memBytes.inc(512);
      expect(memBytes.get()).toBe(1024 * 1024 + 512);
    });
  });

  describe('metrics export', () => {
    it('should export metrics in Prometheus text format', () => {
      const registry = new MetricsRegistry('node-1', { defaultLabels: { node: 'n1' } });
      registry.counter('messages.sent', {}, 'Number of messages sent').inc(7);
      registry.gauge('cluster.size').set(3);

      const text = formatPrometheus(registry.getSnapshot());
      expect(text).toContain('# HELP messages_sent Number of messages sent');
      expect(text).toContain('# TYPE messages_sent counter');
      expect(text).toMatch(/messages_sent\{node="n1"\} 7/);
      expect(text).toContain('# TYPE cluster_size gauge');
      expect(text).toMatch(/cluster_size\{node="n1"\} 3/);
    });

    it('should produce empty output for an empty registry (graceful empty-export)', () => {
      const registry = new MetricsRegistry('node-1');
      const text = formatPrometheus(registry.getSnapshot());
      expect(text).toBe('');
    });
  });
});
