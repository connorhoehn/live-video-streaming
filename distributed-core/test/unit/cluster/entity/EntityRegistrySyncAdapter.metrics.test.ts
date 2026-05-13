/**
 * Metrics tests for EntityRegistrySyncAdapter. Closes audit M4 (v0.3.3).
 */

import { EntityRegistrySyncAdapter } from '../../../../src/cluster/entity/EntityRegistrySyncAdapter';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { PubSubMessageMetadata } from '../../../../src/gateway/pubsub/types';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

const TOPIC = 'entities';

function makePubSub(opts: { failPublish?: boolean } = {}) {
  let handler: ((topic: string, payload: unknown, meta: PubSubMessageMetadata) => void) | null = null;
  return {
    subscribe: jest.fn((_topic: string, h: any) => {
      handler = h;
      return 'sub-1';
    }),
    unsubscribe: jest.fn(),
    publish: jest.fn(() =>
      opts.failPublish
        ? Promise.reject(new Error('pubsub down'))
        : Promise.resolve(),
    ),
    deliver(payload: unknown, publisherNodeId = 'remote-node') {
      handler?.(TOPIC, payload, {
        publisherNodeId,
        messageId: 'x',
        timestamp: Date.now(),
        topic: TOPIC,
      });
    },
  };
}

describe('EntityRegistrySyncAdapter metrics', () => {
  it('increments sync.publish.count{phase=create} when a local entity is created', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    const pubsub = makePubSub();
    const metrics = new MetricsRegistry('node-1');

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC, metrics },
    );
    await adapter.start();

    await registry.proposeEntity('entity-1', { region: 'us-east-1' });
    await new Promise((r) => setImmediate(r));

    expect(metrics.counter('sync.publish.count', { phase: 'create' }).get()).toBe(1);

    await adapter.stop();
    await registry.stop();
  });

  it('increments sync.publish.count{phase=apply} on incoming pubsub message', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    const pubsub = makePubSub();
    const metrics = new MetricsRegistry('node-1');

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC, metrics },
    );
    await adapter.start();

    pubsub.deliver({
      entityId: 'remote-entity',
      ownerNodeId: 'remote-node',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    expect(metrics.counter('sync.publish.count', { phase: 'apply' }).get()).toBe(1);

    await adapter.stop();
    await registry.stop();
  });

  it('increments sync.error.count{phase=publish} when publish rejects', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    const pubsub = makePubSub({ failPublish: true });
    const metrics = new MetricsRegistry('node-1');

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC, metrics, silentErrors: true },
    );
    await adapter.start();

    await registry.proposeEntity('entity-2', {});
    // Wait for the publish promise rejection to flow through.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(metrics.counter('sync.error.count', { phase: 'publish' }).get()).toBe(1);

    await adapter.stop();
    await registry.stop();
  });

  it('does not register any sync.* metrics when no registry is passed', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    const pubsub = makePubSub();
    const metrics = new MetricsRegistry('node-1');

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC },
    );
    await adapter.start();

    await registry.proposeEntity('entity-3', {});
    await new Promise((r) => setImmediate(r));

    const names = metrics.getMetricNames();
    expect(names.filter((n) => n.startsWith('sync.'))).toHaveLength(0);

    await adapter.stop();
    await registry.stop();
  });
});
