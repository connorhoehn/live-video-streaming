import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { EventBusFactory } from '../../../src/messaging/EventBusFactory';
import { EventBus, BusEvent } from '../../../src/messaging/EventBus';

type TestEvents = {
  'user.created': { userId: string };
  'order.placed': { orderId: string };
};

function tempWalPath(): string {
  return path.join(os.tmpdir(), `eventbusfactory-${randomUUID()}.wal`);
}

describe('EventBusFactory', () => {
  it('createLocal returns an EventBus instance', () => {
    const bus = EventBusFactory.createLocal<TestEvents>('node-1', {
      topic: 'identity-events',
    });

    expect(bus).toBeInstanceOf(EventBus);
  });

  it('can start and stop the local EventBus', async () => {
    const bus = EventBusFactory.createLocal<TestEvents>('node-1', {
      topic: 'identity-events',
    });

    expect(bus.isStarted()).toBe(false);
    await bus.start();
    expect(bus.isStarted()).toBe(true);
    await bus.stop();
    expect(bus.isStarted()).toBe(false);
  });

  it('can publish and subscribe to events locally', async () => {
    const bus = EventBusFactory.createLocal<TestEvents>('node-1', {
      topic: 'identity-events',
    });
    await bus.start();

    const received: BusEvent<{ userId: string }>[] = [];

    bus.subscribe('user.created', async (event) => {
      received.push(event);
    });

    const published = await bus.publish('user.created', { userId: 'u42' });

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe('user.created');
    expect(received[0].payload).toEqual({ userId: 'u42' });
    expect(received[0].sourceNodeId).toBe('node-1');
    expect(received[0].id).toBe(published.id);

    await bus.stop();
  });

  it('can create with WAL config without throwing', async () => {
    const walPath = tempWalPath();

    try {
      const bus = EventBusFactory.createLocal<TestEvents>('node-1', {
        topic: 'identity-events',
        walFilePath: walPath,
        walSyncIntervalMs: 0,
      });

      await bus.start();

      // Publish one event so we exercise the WAL write path
      await bus.publish('user.created', { userId: 'u1' });

      await bus.stop();

      // Verify the WAL file was created
      expect(fs.existsSync(walPath)).toBe(true);
    } finally {
      try {
        fs.unlinkSync(walPath);
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('works without WAL config (in-memory only)', async () => {
    const bus = EventBusFactory.createLocal<TestEvents>('node-1', {
      topic: 'identity-events',
    });
    await bus.start();

    const received: BusEvent[] = [];

    bus.subscribeAll(async (event) => {
      received.push(event);
    });

    await bus.publish('user.created', { userId: 'u1' });
    await bus.publish('order.placed', { orderId: 'o1' });

    expect(received).toHaveLength(2);
    expect(received[0].type).toBe('user.created');
    expect(received[1].type).toBe('order.placed');

    const stats = bus.getStats();
    expect(stats.published).toBe(2);
    expect(stats.received).toBe(2);

    await bus.stop();
  });
});
