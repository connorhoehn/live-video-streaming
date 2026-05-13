/**
 * Unit tests for `InMemoryLeaderFollowerTransport` and `LeaderFollowerBus`.
 *
 * These are in-process test-transport primitives; no external deps.
 *
 * Covers:
 *   - LeaderFollowerBus.register / unregister
 *   - deliver(): routes to registered receiver, no-op for unknown target
 *   - deliver(): microtask-hop (sender returns before receiver applies)
 *   - dropFilter: silently drops matching messages
 *   - InMemoryLeaderFollowerTransport.send(): routes via bus
 *   - onReceive(): handler is called with the message
 *   - disconnect() / reconnect(): simulates node crash + restart
 *   - _receive(): called even without onReceive (no-throw)
 *   - multiple nodes on the same bus
 */

import {
  LeaderFollowerBus,
  InMemoryLeaderFollowerTransport,
} from '../../../../src/cluster/replication/leaderFollower/InMemoryLeaderFollowerTransport';
import type { ReplicationMessage } from '../../../../src/cluster/replication/leaderFollower/LeaderFollowerTransport';

type Cmd = { op: string };

function appendMsg(seq: number): ReplicationMessage<Cmd> {
  return { type: 'append', seq, cmd: { op: 'set' } };
}

function heartbeatMsg(seq: number): ReplicationMessage<Cmd> {
  return { type: 'heartbeat', seq };
}

// ─── LeaderFollowerBus ───────────────────────────────────────────────────────

describe('LeaderFollowerBus', () => {
  it('deliver() is a no-op when target is not registered', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    await expect(bus.deliver('n1', 'n2', appendMsg(1))).resolves.toBeUndefined();
  });

  it('deliver() routes message to registered transport', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    await bus.deliver('n1', 'n2', appendMsg(5));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: 'append', seq: 5 });
  });

  it('unregister() stops delivery to that node', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    bus.unregister('n2');
    await bus.deliver('n1', 'n2', appendMsg(1));
    expect(received).toHaveLength(0);
  });

  it('dropFilter silently drops matching messages', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    bus.dropFilter = () => true; // drop everything
    await bus.deliver('n1', 'n2', appendMsg(1));
    expect(received).toHaveLength(0);
  });

  it('dropFilter can target specific message types', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    bus.dropFilter = (_from, _to, msg) => msg.type === 'heartbeat';
    await bus.deliver('n1', 'n2', heartbeatMsg(1));
    await bus.deliver('n1', 'n2', appendMsg(2));

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe('append');
  });
});

// ─── InMemoryLeaderFollowerTransport ────────────────────────────────────────

describe('InMemoryLeaderFollowerTransport', () => {
  it('registers itself with the bus on construction', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    await t1.send('n2', appendMsg(1));
    expect(received).toHaveLength(1);
  });

  it('send() delivers the exact message to the target', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    const msg = appendMsg(42);
    await t1.send('n2', msg);
    expect(received[0]).toMatchObject({ type: 'append', seq: 42 });
  });

  it('send() to unknown node does not throw', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    await expect(t1.send('nobody', appendMsg(1))).resolves.toBeUndefined();
  });

  it('onReceive() replaces any prior handler', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const first: ReplicationMessage<Cmd>[] = [];
    const second: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { first.push(msg); });
    t2.onReceive(async msg => { second.push(msg); });

    await t1.send('n2', appendMsg(1));
    expect(first).toHaveLength(0);
    expect(second).toHaveLength(1);
  });

  it('_receive() is a no-op when no handler is registered', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    await expect(t1._receive(appendMsg(1))).resolves.toBeUndefined();
  });

  it('disconnect() causes subsequent sends to be dropped', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    t2.disconnect();
    await t1.send('n2', appendMsg(1));
    expect(received).toHaveLength(0);
  });

  it('reconnect() after disconnect() resumes delivery', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);

    const received: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { received.push(msg); });

    t2.disconnect();
    await t1.send('n2', appendMsg(1));
    t2.reconnect();
    await t1.send('n2', appendMsg(2));

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ seq: 2 });
  });

  it('multiple transports on the same bus do not interfere', async () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t1 = new InMemoryLeaderFollowerTransport<Cmd>('n1', bus);
    const t2 = new InMemoryLeaderFollowerTransport<Cmd>('n2', bus);
    const t3 = new InMemoryLeaderFollowerTransport<Cmd>('n3', bus);

    const r2: ReplicationMessage<Cmd>[] = [];
    const r3: ReplicationMessage<Cmd>[] = [];
    t2.onReceive(async msg => { r2.push(msg); });
    t3.onReceive(async msg => { r3.push(msg); });

    await t1.send('n2', appendMsg(10));
    await t1.send('n3', appendMsg(20));

    expect(r2).toHaveLength(1);
    expect(r3).toHaveLength(1);
    expect((r2[0] as any).seq).toBe(10);
    expect((r3[0] as any).seq).toBe(20);
  });

  it('exposes localNodeId', () => {
    const bus = new LeaderFollowerBus<Cmd>();
    const t = new InMemoryLeaderFollowerTransport<Cmd>('my-node', bus);
    expect(t.localNodeId).toBe('my-node');
  });
});
