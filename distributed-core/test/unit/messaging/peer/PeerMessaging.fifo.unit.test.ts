/**
 * Unit tests for per-peer-per-topic FIFO ordering in PeerMessaging.
 *
 * Exercises the `fifo: true` option added in v0.5.2. Uses the same mock
 * pattern from PeerMessaging.unit.test.ts with a controllable send gate.
 */

import { EventEmitter } from 'events';
import { Transport } from '../../../../src/transport/Transport';
import { Message, MessageType, NodeId } from '../../../../src/types';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';
import { PeerEnvelope } from '../../../../src/messaging/peer/types';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

interface MockMember {
  id: string;
  status: string;
  metadata?: { address?: string; port?: number };
}

class MockTransport extends Transport {
  public sent: { message: Message; target: NodeId }[] = [];
  private msgListeners: Array<(m: Message) => void> = [];
  /** Wire pair: when set, sends are forwarded to the peer's listeners. */
  public peer: MockTransport | null = null;
  private nodeId: NodeId;

  /** Deferred sends: resolve functions to complete blocked sends. */
  public pendingSends: Array<() => void> = [];
  /** When true, send() blocks until manually released. */
  public blockSends = false;

  constructor(nodeId: NodeId) {
    super();
    this.nodeId = nodeId;
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async send(message: Message, target: NodeId): Promise<void> {
    this.sent.push({ message, target });
    if (this.blockSends) {
      await new Promise<void>(resolve => {
        this.pendingSends.push(resolve);
      });
    }
    if (this.peer && target.id === this.peer.nodeId.id) {
      process.nextTick(() => this.peer!.deliver(message));
    }
  }
  onMessage(callback: (message: Message) => void): void {
    this.msgListeners.push(callback);
  }
  removeMessageListener(callback: (message: Message) => void): void {
    const i = this.msgListeners.indexOf(callback);
    if (i !== -1) this.msgListeners.splice(i, 1);
  }
  getConnectedNodes(): NodeId[] { return []; }
  getLocalNodeInfo(): NodeId { return this.nodeId; }

  deliver(message: Message): void {
    for (const listener of [...this.msgListeners]) listener(message);
  }

  /** Release the oldest blocked send. */
  releaseSend(): void {
    const resolve = this.pendingSends.shift();
    if (resolve) resolve();
  }

  /** Release all blocked sends. */
  releaseAll(): void {
    while (this.pendingSends.length > 0) this.releaseSend();
  }
}

class MockMembership extends EventEmitter {
  private members = new Map<string, MockMember>();
  add(m: MockMember): void { this.members.set(m.id, m); }
  getMember(id: string) { return this.members.get(id) ?? undefined; }
}

class MockClusterManager extends EventEmitter {
  membership: MockMembership;
  constructor() {
    super();
    this.membership = new MockMembership();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setup(opts?: { defaultFifo?: boolean }) {
  const nodeA: NodeId = { id: 'node-a', address: '127.0.0.1', port: 4001 };
  const nodeB: NodeId = { id: 'node-b', address: '127.0.0.1', port: 4002 };
  const nodeC: NodeId = { id: 'node-c', address: '127.0.0.1', port: 4003 };

  const transport = new MockTransport(nodeA);
  const cluster = new MockClusterManager();
  cluster.membership.add({ id: 'node-b', status: 'ALIVE', metadata: { address: '127.0.0.1', port: 4002 } });
  cluster.membership.add({ id: 'node-c', status: 'ALIVE', metadata: { address: '127.0.0.1', port: 4003 } });

  const pm = new PeerMessaging(
    'node-a',
    transport as unknown as Transport,
    cluster as any,
    { defaultFifo: opts?.defaultFifo ?? false },
  );
  pm.start();
  return { transport, cluster, pm };
}

function extractPayload(msg: Message): unknown {
  return (msg.data as PeerEnvelope)?.payload;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PeerMessaging FIFO ordering', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('non-FIFO sends dispatch concurrently (no serialization)', async () => {
    const { transport, pm } = setup();
    transport.blockSends = true;

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 });
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 });

    // Both sends should enter transport immediately (concurrent)
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(2);

    transport.releaseAll();
    await Promise.all([p1, p2]);
    pm.stop();
  });

  test('FIFO serializes sends to same (peer, topic)', async () => {
    const { transport, pm } = setup();
    transport.blockSends = true;

    const order: number[] = [];
    const origSend = transport.send.bind(transport);
    transport.send = async (msg: Message, target: NodeId) => {
      const payload = (msg.data as PeerEnvelope)?.payload as { seq: number };
      order.push(payload.seq);
      return origSend(msg, target);
    };

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: true });
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 }, { fifo: true });
    const p3 = pm.sendToPeer('node-b', 'topic-a', { seq: 3 }, { fifo: true });

    // Only msg 1 should be in transport; 2 and 3 wait.
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(1);
    expect(order).toEqual([1]);

    // Release msg 1 → msg 2 dispatches
    transport.releaseSend();
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(1);
    expect(order).toEqual([1, 2]);

    // Release msg 2 → msg 3 dispatches
    transport.releaseSend();
    await jest.advanceTimersByTimeAsync(20);
    expect(order).toEqual([1, 2, 3]);

    transport.releaseAll();
    await Promise.all([p1, p2, p3]);
    pm.stop();
  });

  test('FIFO on different topics to same peer are independent', async () => {
    const { transport, pm } = setup();
    transport.blockSends = true;

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: true });
    const p2 = pm.sendToPeer('node-b', 'topic-b', { seq: 2 }, { fifo: true });

    // Both should dispatch concurrently (different topics)
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(2);

    transport.releaseAll();
    await Promise.all([p1, p2]);
    pm.stop();
  });

  test('FIFO on same topic to different peers are independent', async () => {
    const { transport, pm } = setup();
    transport.blockSends = true;

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: true });
    const p2 = pm.sendToPeer('node-c', 'topic-a', { seq: 2 }, { fifo: true });

    // Both should dispatch concurrently (different peers)
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(2);

    transport.releaseAll();
    await Promise.all([p1, p2]);
    pm.stop();
  });

  test('defaultFifo config applies when per-call option is absent', async () => {
    const { transport, pm } = setup({ defaultFifo: true });
    transport.blockSends = true;

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 });
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 });

    // defaultFifo=true: only 1 should be in transport
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(1);

    // Release first send; p2 wakes from FIFO gate and enters transport
    transport.releaseSend();
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(1);

    // Release second send
    transport.releaseSend();
    await Promise.all([p1, p2]);
    pm.stop();
  });

  test('per-call fifo=false overrides defaultFifo=true', async () => {
    const { transport, pm } = setup({ defaultFifo: true });
    transport.blockSends = true;

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: false });
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 }, { fifo: false });

    // fifo=false override: both dispatch concurrently
    await jest.advanceTimersByTimeAsync(20);
    expect(transport.pendingSends).toHaveLength(2);

    transport.releaseAll();
    await Promise.all([p1, p2]);
    pm.stop();
  });

  test('stop() releases FIFO waiters without hanging', async () => {
    const { transport, pm } = setup();
    transport.blockSends = true;

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: true });
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 }, { fifo: true });

    await jest.advanceTimersByTimeAsync(20);

    // Stop releases FIFO waiters; disable blocking so freed waiter doesn't hang
    transport.blockSends = false;
    pm.stop();
    transport.releaseAll(); // release p1 which is still blocked

    // Both promises should resolve (not hang)
    await Promise.race([
      Promise.allSettled([p1, p2]),
      new Promise((_, rej) => setTimeout(() => rej(new Error('hung')), 2000)),
    ]);
  });

  test('FIFO preserves order even when first send errors', async () => {
    const { transport, pm } = setup();
    let callCount = 0;
    const order: number[] = [];

    const origSend = transport.send.bind(transport);
    transport.send = async (msg: Message, target: NodeId) => {
      callCount++;
      const payload = (msg.data as PeerEnvelope)?.payload as { seq: number };
      order.push(payload.seq);
      if (callCount === 1) {
        throw new Error('transient-failure');
      }
      return origSend(msg, target);
    };

    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: true });
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 }, { fifo: true });

    await expect(p1).rejects.toThrow('transient-failure');
    await p2;

    // seq 1 dispatched first (then failed), seq 2 dispatched second
    expect(order).toEqual([1, 2]);
    pm.stop();
  });

  test('mixed FIFO and non-FIFO sends on same (peer, topic)', async () => {
    const { transport, pm } = setup();
    transport.blockSends = true;

    // FIFO send occupies the slot
    const p1 = pm.sendToPeer('node-b', 'topic-a', { seq: 1 }, { fifo: true });

    await jest.advanceTimersByTimeAsync(10);

    // Non-FIFO send to same (peer, topic) should NOT be blocked
    const p2 = pm.sendToPeer('node-b', 'topic-a', { seq: 2 }, { fifo: false });

    await jest.advanceTimersByTimeAsync(20);
    // Both should be in transport (non-FIFO bypasses the gate)
    expect(transport.pendingSends).toHaveLength(2);

    transport.releaseAll();
    await Promise.all([p1, p2]);
    pm.stop();
  });
});
