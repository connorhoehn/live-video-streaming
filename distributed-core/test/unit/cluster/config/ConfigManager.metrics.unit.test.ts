/**
 * Metrics tests for ConfigManager (M4 reversal in v0.4.0).
 *
 * Mirrors the failure-detector-metrics.unit.test.ts pattern: build the
 * manager with an optional MetricsRegistry, drive the metric-emitting
 * surfaces, then assert the registered counters reflect the activity.
 * Also asserts the no-registry path stays a no-op.
 */

import {
  ConfigManager,
  ConfigValidationError,
} from '../../../../src/cluster/config/ConfigManager';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

function isNumber(v: unknown): v is number {
  return typeof v === 'number';
}

interface Harness {
  manager: ConfigManager;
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
  const manager = new ConfigManager(registry, {
    localNodeId,
    metrics: opts.withMetrics ? metrics : undefined,
  });
  await manager.start();

  return {
    manager,
    metrics,
    cleanup: async () => {
      await manager.stop();
      await registry.stop();
    },
  };
}

describe('ConfigManager metrics', () => {
  it('increments config.set.count{key} on successful set()', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      h.manager.register({ key: 'timeout', defaultValue: 5000, validator: isNumber });
      h.manager.register({ key: 'name', defaultValue: 'x', validator: isString });

      await h.manager.set('timeout', 9000);
      await h.manager.set('timeout', 10_000);
      await h.manager.set('name', 'foo');

      expect(h.metrics.counter('config.set.count', { key: 'timeout' }).get()).toBe(2);
      expect(h.metrics.counter('config.set.count', { key: 'name' }).get()).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('increments config.delete.count{key} on clear() that actually removed an entry', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      h.manager.register({ key: 'timeout', defaultValue: 5000, validator: isNumber });
      await h.manager.set('timeout', 9000);
      await h.manager.clear('timeout');
      // No-op clear (already removed) — should not increment.
      await h.manager.clear('timeout');

      expect(h.metrics.counter('config.delete.count', { key: 'timeout' }).get()).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('increments config.validation.failure.count{key} when set() throws ConfigValidationError', async () => {
    const h = await makeHarness({ withMetrics: true });
    try {
      h.manager.register({ key: 'name', defaultValue: 'default', validator: isString });

      await expect(
        h.manager.set('name', 42 as unknown as string),
      ).rejects.toBeInstanceOf(ConfigValidationError);
      await expect(
        h.manager.set('name', 99 as unknown as string),
      ).rejects.toBeInstanceOf(ConfigValidationError);

      expect(
        h.metrics.counter('config.validation.failure.count', { key: 'name' }).get(),
      ).toBe(2);
      // A failed validation must NOT also bump the success counter.
      expect(h.metrics.counter('config.set.count', { key: 'name' }).get()).toBe(0);
    } finally {
      await h.cleanup();
    }
  });

  it('does not register any config.* metrics when no registry is passed', async () => {
    const h = await makeHarness({ withMetrics: false });
    try {
      h.manager.register({ key: 'timeout', defaultValue: 5000, validator: isNumber });
      await h.manager.set('timeout', 9000);
      await h.manager.clear('timeout');

      const names = h.metrics.getMetricNames();
      expect(names.filter((n) => n.startsWith('config.'))).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });
});
