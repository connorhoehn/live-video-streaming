import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { EventBus } from '../../../src/messaging/EventBus';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { defaultLogger } from '../../../src/common/logger';

function makePubSub() {
  let handler: ((topic: string, payload: unknown, meta: any) => void) | null = null;
  return {
    subscribe: jest.fn((topic: string, h: (topic: string, payload: unknown, meta: any) => void) => {
      handler = h;
      return 'sub-1';
    }),
    unsubscribe: jest.fn(),
    publish: jest.fn(async (topic: string, payload: unknown) => {
      handler?.(topic, payload, {
        publisherNodeId: 'node-1',
        messageId: 'x',
        timestamp: Date.now(),
        topic,
      });
    }),
  };
}

function tempWalPath(): string {
  return path.join(os.tmpdir(), `${randomUUID()}.wal`);
}

type TestEvents = {
  'user.created': { userId: string };
};

describe('EventBus WAL replay observability', () => {
  it('emits replay metric and log line when N>0 entries replayed on restart', async () => {
    const walPath = tempWalPath();

    // Seed WAL with 3 events.
    const pubsub1 = makePubSub();
    const bus1 = new EventBus<TestEvents>(pubsub1 as any, 'node-1', {
      topic: 'events:test',
      walFilePath: walPath,
    });
    await bus1.start();
    await bus1.publish('user.created', { userId: 'u1' });
    await bus1.publish('user.created', { userId: 'u2' });
    await bus1.publish('user.created', { userId: 'u3' });
    await bus1.stop();

    // Restart with a fresh metrics registry and capture log output.
    const metrics = new MetricsRegistry('node-1');
    const frameworkSpy = jest.spyOn(defaultLogger, 'framework').mockImplementation(() => {});

    const pubsub2 = makePubSub();
    const bus2 = new EventBus<TestEvents>(pubsub2 as any, 'node-1', {
      topic: 'events:test',
      walFilePath: walPath,
      metrics,
    });
    await bus2.start();

    // Metric incremented by 3.
    const counterValue = metrics.counter('eventbus.wal.replay.entries').get();
    expect(counterValue).toBe(3);

    // Log line emitted matching the documented shape.
    expect(frameworkSpy).toHaveBeenCalledTimes(1);
    const logged = frameworkSpy.mock.calls[0][0] as string;
    expect(logged).toMatch(/^\[eventbus\] resumed from WAL: 3 entries in \d+ms$/);

    frameworkSpy.mockRestore();
    await bus2.stop();
  });

  it('does not crash and does not log when no entries are replayed (fresh WAL)', async () => {
    const walPath = tempWalPath();
    const metrics = new MetricsRegistry('node-1');
    const frameworkSpy = jest.spyOn(defaultLogger, 'framework').mockImplementation(() => {});

    const pubsub = makePubSub();
    const bus = new EventBus<TestEvents>(pubsub as any, 'node-1', {
      topic: 'events:test',
      walFilePath: walPath,
      metrics,
    });

    await expect(bus.start()).resolves.not.toThrow();

    // No log line for the empty-WAL case.
    expect(frameworkSpy).not.toHaveBeenCalled();

    // Metric should not have been touched (counter doesn't exist).
    const snapshot = metrics.getSnapshot();
    const replayMetric = snapshot.metrics.find((m) => m.name === 'eventbus.wal.replay.entries');
    expect(replayMetric).toBeUndefined();

    frameworkSpy.mockRestore();
    await bus.stop();
  });

  it('works without a MetricsRegistry wired (no crash on replay)', async () => {
    const walPath = tempWalPath();

    // Seed.
    const pubsub1 = makePubSub();
    const bus1 = new EventBus<TestEvents>(pubsub1 as any, 'node-1', {
      topic: 'events:test',
      walFilePath: walPath,
    });
    await bus1.start();
    await bus1.publish('user.created', { userId: 'u1' });
    await bus1.publish('user.created', { userId: 'u2' });
    await bus1.stop();

    // Restart with NO metrics registry. Must not throw.
    const frameworkSpy = jest.spyOn(defaultLogger, 'framework').mockImplementation(() => {});
    const pubsub2 = makePubSub();
    const bus2 = new EventBus<TestEvents>(pubsub2 as any, 'node-1', {
      topic: 'events:test',
      walFilePath: walPath,
    });

    await expect(bus2.start()).resolves.not.toThrow();

    // Log line still emitted even without a metrics registry.
    expect(frameworkSpy).toHaveBeenCalledTimes(1);
    const logged = frameworkSpy.mock.calls[0][0] as string;
    expect(logged).toMatch(/^\[eventbus\] resumed from WAL: 2 entries in \d+ms$/);

    frameworkSpy.mockRestore();
    await bus2.stop();
  });
});
