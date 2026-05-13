import { FixtureEventBus } from '../../../src/testing/FixtureEventBus';
import { BusEvent } from '../../../src/messaging/EventBus';

type TestEvents = {
  'user.created': { userId: string };
  'order.placed': { orderId: string };
};

describe('FixtureEventBus', () => {
  let bus: FixtureEventBus<TestEvents> | null = null;

  afterEach(async () => {
    if (bus) {
      await bus.stop();
      bus = null;
    }
  });

  it('start() / stop() flips isStarted()', async () => {
    bus = new FixtureEventBus<TestEvents>();
    expect(bus.isStarted()).toBe(false);

    await bus.start();
    expect(bus.isStarted()).toBe(true);

    await bus.stop();
    expect(bus.isStarted()).toBe(false);
  });

  it('start() and stop() are both idempotent', async () => {
    bus = new FixtureEventBus<TestEvents>();
    await bus.start();
    await bus.start();
    await bus.stop();
    await bus.stop();
    expect(bus.isStarted()).toBe(false);
  });

  it('publish() round-trips to subscribe() handlers', async () => {
    bus = new FixtureEventBus<TestEvents>();
    await bus.start();

    const received: BusEvent<{ userId: string }>[] = [];
    bus.subscribe('user.created', async (event) => {
      received.push(event);
    });

    await bus.publish('user.created', { userId: 'u1' });
    await bus.publish('user.created', { userId: 'u2' });

    expect(received).toHaveLength(2);
    expect(received[0].payload).toEqual({ userId: 'u1' });
    expect(received[1].payload).toEqual({ userId: 'u2' });
  });

  it('allReceived(topic) returns every observed BusEvent', async () => {
    bus = new FixtureEventBus<TestEvents>({ topic: 'events:test' });
    await bus.start();

    await bus.publish('user.created', { userId: 'u1' });
    await bus.publish('order.placed', { orderId: 'o1' });

    const all = bus.allReceived('events:test');
    expect(all).toHaveLength(2);
    expect(all.map(e => e.type)).toEqual(['user.created', 'order.placed']);
  });

  it('allReceived() defaults to the configured topic', async () => {
    bus = new FixtureEventBus<TestEvents>({ topic: 'events:default' });
    await bus.start();
    await bus.publish('user.created', { userId: 'u1' });

    expect(bus.allReceived()).toHaveLength(1);
  });

  it('waitForMessage() resolves when a matching message arrives', async () => {
    bus = new FixtureEventBus<TestEvents>({ topic: 'events:test' });
    await bus.start();

    const promise = bus.waitForMessage(
      'events:test',
      e => e.type === 'order.placed',
      2000,
    );

    // Publish a non-matching message first, then a matching one.
    await bus.publish('user.created', { userId: 'u1' });
    await bus.publish('order.placed', { orderId: 'o42' });

    const event = await promise;
    expect(event.type).toBe('order.placed');
    expect((event.payload as { orderId: string }).orderId).toBe('o42');
  });

  it('waitForMessage() resolves immediately if a match is already buffered', async () => {
    bus = new FixtureEventBus<TestEvents>({ topic: 'events:test' });
    await bus.start();
    await bus.publish('user.created', { userId: 'u1' });

    const event = await bus.waitForMessage(
      'events:test',
      e => e.type === 'user.created',
      500,
    );
    expect(event.type).toBe('user.created');
  });

  it('waitForMessage() rejects on timeout', async () => {
    bus = new FixtureEventBus<TestEvents>({ topic: 'events:test' });
    await bus.start();

    await expect(
      bus.waitForMessage('events:test', () => false, 50),
    ).rejects.toThrow(/timed out/);
  });

  it('observed buffer is empty before start()', () => {
    bus = new FixtureEventBus<TestEvents>();
    expect(bus.allReceived()).toEqual([]);
  });
});
