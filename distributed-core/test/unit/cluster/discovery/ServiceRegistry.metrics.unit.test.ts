/**
 * Metrics tests for ServiceRegistry (M4 reversal in v0.4.0).
 *
 * Mirrors the failure-detector-metrics.unit.test.ts pattern: build the
 * registry with an optional MetricsRegistry, drive the metric-emitting
 * surfaces, then assert the registered counters reflect the activity.
 * Also asserts the no-registry path stays a no-op.
 */

import {
  ServiceRegistry,
  UnknownServiceError,
} from '../../../../src/cluster/discovery/ServiceRegistry';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

interface Harness {
  sr: ServiceRegistry;
  metrics: MetricsRegistry;
  cleanup: () => Promise<void>;
}

async function makeHarness(opts: { withMetrics: boolean }): Promise<Harness> {
  const localNodeId = 'node-1';
  const registry = EntityRegistryFactory.createMemory(localNodeId, {
    enableTestMode: true,
  });
  await registry.start();

  const metrics = new MetricsRegistry(localNodeId);
  const sr = new ServiceRegistry(registry as any, {
    localNodeId,
    metrics: opts.withMetrics ? metrics : undefined,
  });
  await sr.start();

  return {
    sr,
    metrics,
    cleanup: async () => {
      await sr.stop();
      await registry.stop();
    },
  };
}

describe('ServiceRegistry metrics', () => {
  it('increments service.endpoint.register.count{service} on register()', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      await h.sr.register('video', '10.0.0.1', 8080);
      await h.sr.register('video', '10.0.0.2', 8081);
      await h.sr.register('audio', '10.0.0.3', 8082);

      expect(
        h.metrics.counter('service.endpoint.register.count', { service: 'video' }).get(),
      ).toBe(2);
      expect(
        h.metrics.counter('service.endpoint.register.count', { service: 'audio' }).get(),
      ).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('increments service.endpoint.unregister.count{service} on successful unregister()', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      const ep = await h.sr.register('video', '10.0.0.1', 8080);
      const removed = await h.sr.unregister(ep.endpointId);
      expect(removed).toBe(true);

      expect(
        h.metrics.counter('service.endpoint.unregister.count', { service: 'video' }).get(),
      ).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('increments service.endpoint.select.count{service,strategy} on selectOne()', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      await h.sr.register('video', '10.0.0.1', 8080);
      await h.sr.register('video', '10.0.0.2', 8081);

      h.sr.selectOne('video', 'first');
      h.sr.selectOne('video', 'first');
      h.sr.selectOne('video', 'round-robin');

      expect(
        h.metrics
          .counter('service.endpoint.select.count', { service: 'video', strategy: 'first' })
          .get(),
      ).toBe(2);
      expect(
        h.metrics
          .counter('service.endpoint.select.count', {
            service: 'video',
            strategy: 'round-robin',
          })
          .get(),
      ).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('increments service.endpoint.unknown.count{service} when selectOne() throws', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      expect(() => h.sr.selectOne('does-not-exist')).toThrow(UnknownServiceError);
      expect(() => h.sr.selectOne('does-not-exist')).toThrow(UnknownServiceError);

      expect(
        h.metrics
          .counter('service.endpoint.unknown.count', { service: 'does-not-exist' })
          .get(),
      ).toBe(2);
    } finally {
      await h.cleanup();
    }
  });

  it('does not register any service.* metrics when no registry is passed', async () => {
    const h = await makeHarness({ withMetrics: false });
    try {
      const ep = await h.sr.register('video', '10.0.0.1', 8080);
      h.sr.selectOne('video', 'first');
      await h.sr.unregister(ep.endpointId);

      const names = h.metrics.getMetricNames();
      expect(names.filter((n) => n.startsWith('service.'))).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });
});
