/**
 * H5 — EntityRegistrySyncAdapter must surface publish/apply errors via
 * `defaultLogger.error` AND a `'sync:error'` event. Silent swallow only when
 * `silentErrors: true` is configured.
 */

import {
  EntityRegistrySyncAdapter,
  EntityRegistrySyncErrorEvent,
} from '../../../../src/cluster/entity/EntityRegistrySyncAdapter';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { defaultLogger } from '../../../../src/common/logger';
import { EntityUpdate } from '../../../../src/persistence/wal/types';
import { PubSubMessageMetadata } from '../../../../src/gateway/pubsub/types';

function makePubSubRejectingPublish(rejectionReason = new Error('publish failed')) {
  let handler: ((topic: string, payload: unknown, meta: PubSubMessageMetadata) => void) | null = null;
  return {
    subscribe: jest.fn((_topic: string, h: any) => {
      handler = h;
      return 'sub-1';
    }),
    unsubscribe: jest.fn(),
    publish: jest.fn().mockRejectedValue(rejectionReason),
    deliver(payload: unknown, publisherNodeId = 'remote-node') {
      handler?.('entities', payload, {
        publisherNodeId,
        messageId: 'x',
        timestamp: Date.now(),
        topic: 'entities',
      });
    },
  };
}

describe('EntityRegistrySyncAdapter — error routing (H5)', () => {
  const TOPIC = 'entities';
  let loggerErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    loggerErrorSpy = jest.spyOn(defaultLogger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    loggerErrorSpy.mockRestore();
  });

  it('failed publish → emits "sync:error" with phase="publish" AND calls defaultLogger.error', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    const pubsub = makePubSubRejectingPublish(new Error('redis down'));

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC },
    );
    await adapter.start();

    const errorEvents: EntityRegistrySyncErrorEvent[] = [];
    adapter.on('sync:error', (e: EntityRegistrySyncErrorEvent) => errorEvents.push(e));

    await registry.proposeEntity('e1');

    // Let the publish rejection settle
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]).toMatchObject({
      phase: 'publish',
      topic: TOPIC,
    });
    expect(errorEvents[0].error).toBeInstanceOf(Error);
    expect((errorEvents[0].error as Error).message).toBe('redis down');

    expect(loggerErrorSpy).toHaveBeenCalled();
    const logArgs = loggerErrorSpy.mock.calls[0];
    expect(String(logArgs[0])).toMatch(/EntityRegistrySyncAdapter/);
    expect(String(logArgs[0])).toMatch(/publish/);

    await adapter.stop();
    await registry.stop();
  });

  it('failed applyRemoteUpdate → emits "sync:error" with phase="apply" AND calls defaultLogger.error', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    // Force applyRemoteUpdate to reject
    jest
      .spyOn(registry, 'applyRemoteUpdate')
      .mockRejectedValue(new Error('apply boom'));

    const pubsub = makePubSubRejectingPublish();
    pubsub.publish.mockResolvedValue(undefined); // only test apply path here

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC },
    );
    await adapter.start();

    const errorEvents: EntityRegistrySyncErrorEvent[] = [];
    adapter.on('sync:error', (e: EntityRegistrySyncErrorEvent) => errorEvents.push(e));

    const update: EntityUpdate = {
      entityId: 'remote-e1',
      ownerNodeId: 'node-2',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
    };
    pubsub.deliver(update, 'node-2');

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]).toMatchObject({
      phase: 'apply',
      topic: TOPIC,
    });
    expect((errorEvents[0].error as Error).message).toBe('apply boom');

    expect(loggerErrorSpy).toHaveBeenCalled();
    const logArgs = loggerErrorSpy.mock.calls[0];
    expect(String(logArgs[0])).toMatch(/apply/);

    await adapter.stop();
    await registry.stop();
  });

  it('silentErrors: true suppresses both "sync:error" event and defaultLogger.error', async () => {
    const registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
    const pubsub = makePubSubRejectingPublish(new Error('still down'));

    const adapter = new EntityRegistrySyncAdapter(
      registry as any,
      pubsub as any,
      'node-1',
      { topic: TOPIC, silentErrors: true },
    );
    await adapter.start();

    const errorEvents: EntityRegistrySyncErrorEvent[] = [];
    adapter.on('sync:error', (e: EntityRegistrySyncErrorEvent) => errorEvents.push(e));

    await registry.proposeEntity('e2');

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(errorEvents).toHaveLength(0);
    expect(loggerErrorSpy).not.toHaveBeenCalled();

    await adapter.stop();
    await registry.stop();
  });
});
