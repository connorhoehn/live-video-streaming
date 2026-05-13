/**
 * Unit tests for at-least-once delivery in PeerMessaging.
 *
 * Exercises the retry + ack + dedup paths added by the at-least-once
 * delivery semantics. Uses the same MockTransport / MockClusterManager
 * pattern from PeerMessaging.unit.test.ts.
 */

import { EventEmitter } from 'events';
import { Transport } from '../../../../src/transport/Transport';
import { Message, MessageType, NodeId } from '../../../../src/types';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';
import { PeerEnvelope } from '../../../../src/messaging/peer/types';
import { PeerSendTimeoutError } from '../../../../src/common/errors';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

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
  public failNextSend = false;
  /** When > 0, silently drop (don't deliver to peer) the next N sends. */
  public dropNextN = 0;
  private nodeId: NodeId;

  constructor(nodeId: NodeId) {
    super();
    this.nodeId = nodeId;
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async send(message: Message, target: NodeId): Promise<void> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('mock-send-failed');
    }
    this.sent.push({ message, target });
    if (this.dropNextN > 0) {
      this.dropNextN--;
      return; // Swallow — don't forward to peer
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
  getConnectedNodes(): NodeId[] {
    return [];
  }
  getLocalNodeInfo(): NodeId {
    return this.nodeId;
  }
  deliver(message: Message): void {
    for (const listener of [...this.msgListeners]) listener(message);
  }
}

class MockMembership extends EventEmitter {
  private members = new Map<string, MockMember>();
  add(m: MockMember): void {
    this.members.set(m.id, m);
  }
  getMember(id: string): MockMember | undefined {
    return this.members.get(id);
  }
}

class MockClusterManager extends EventEmitter {
  public membership = new MockMembership();
}

interface Rig {
  transport: MockTransport;
  cluster: MockClusterManager;
  peer: PeerMessaging;
  metrics: MetricsRegistry;
}

function makeRig(localId: string, overrides?: Record<string, unknown>): Rig {
  const metrics = new MetricsRegistry(localId);
  const transport = new MockTransport({ id: localId, address: '127.0.0.1', port: 0 });
  const cluster = new MockClusterManager() as any;
  const peer = new PeerMessaging(localId, transport as any, cluster, {
    maxQueueSize: 100,
    defaultTimeoutMs: 50, // short for fast tests
    metrics,
    dedupTtlMs: 60_000,
    ...overrides,
  });
  peer.start();
  return { transport, cluster: cluster as MockClusterManager, peer, metrics };
}

function makeWiredPair(overrides?: Record<string, unknown>): { a: Rig; b: Rig } {
  const a = makeRig('a', overrides);
  const b = makeRig('b', overrides);
  a.transport.peer = b.transport;
  b.transport.peer = a.transport;
  a.cluster.membership.add({ id: 'b', status: 'ALIVE' });
  b.cluster.membership.add({ id: 'a', status: 'ALIVE' });
  return { a, b };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PeerMessaging at-least-once delivery', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('at-most-once is the default — sends once, no ack expected', async () => {
    const { a, b } = makeWiredPair();
    const received: any[] = [];
    b.peer.onPeerMessage('t', (ctx) => { received.push(ctx.payload); });

    await a.peer.sendToPeer('b', 't', { n: 1 });

    // Wait a tick for delivery
    await jest.advanceTimersByTimeAsync(20);

    expect(received).toEqual([{ n: 1 }]);

    // Only 1 send from a — no retry, no ack traffic
    const msgSends = a.transport.sent.filter(
      s => (s.message.data as PeerEnvelope).kind === 'msg',
    );
    expect(msgSends.length).toBe(1);

    // No ack sent back from b (at-most-once doesn't set attempt)
    const acks = b.transport.sent.filter(
      s => (s.message.data as PeerEnvelope).kind === 'ack',
    );
    expect(acks.length).toBe(0);

    a.peer.stop();
    b.peer.stop();
  });

  it('at-least-once sends and receives ack', async () => {
    const { a, b } = makeWiredPair();
    const received: any[] = [];
    b.peer.onPeerMessage('t', (ctx) => { received.push(ctx.payload); });

    const sendPromise = a.peer.sendToPeer('b', 't', { n: 2 }, {
      deliverySemantics: 'at-least-once',
      retries: 2,
    });

    // Wait for delivery + ack round-trip
    await jest.advanceTimersByTimeAsync(100);
    await sendPromise;

    expect(received).toEqual([{ n: 2 }]);

    // Sender sent exactly 1 msg (no retry needed)
    const msgSends = a.transport.sent.filter(
      s => (s.message.data as PeerEnvelope).kind === 'msg',
    );
    expect(msgSends.length).toBe(1);

    // Receiver sent back an ack
    const acks = b.transport.sent.filter(
      s => (s.message.data as PeerEnvelope).kind === 'ack',
    );
    expect(acks.length).toBe(1);
    const ackEnv = acks[0].message.data as PeerEnvelope;
    expect(ackEnv.inReplyTo).toBe(msgSends[0].message.id);

    a.peer.stop();
    b.peer.stop();
  });

  it('retries on no ack — receiver drops first message, second attempt succeeds', async () => {
    // Use a per-attempt timeout (800ms) long enough that the deadline
    // (now + 800*2 = +1600ms) survives the ~1300ms it takes for the
    // first ack-timeout (800ms) + backoff (500ms) + delivery.
    const { a, b } = makeWiredPair({ defaultTimeoutMs: 800 });
    const received: any[] = [];
    b.peer.onPeerMessage('t', (ctx) => { received.push(ctx.payload); });

    // Drop the first send from a (the msg), so no ack comes back.
    // The retry (attempt 2) will go through since dropNextN is now 0.
    a.transport.dropNextN = 1;

    const sendPromise = a.peer.sendToPeer('b', 't', { n: 3 }, {
      deliverySemantics: 'at-least-once',
      retries: 1,
    });

    // Advance through the retry cycle: ack timeout + backoff + retry
    await jest.advanceTimersByTimeAsync(800 + 500 + 100);
    await sendPromise;

    // Handler fired once (second attempt)
    expect(received).toEqual([{ n: 3 }]);

    // Sender sent 2 msg envelopes (first dropped, second delivered)
    const msgSends = a.transport.sent.filter(
      s => (s.message.data as PeerEnvelope).kind === 'msg',
    );
    expect(msgSends.length).toBe(2);

    a.peer.stop();
    b.peer.stop();
  }, 15_000);

  it('dedup on receiver — same envelope.id delivered twice fires handler only once', async () => {
    const { a, b } = makeWiredPair();
    const received: any[] = [];
    b.peer.onPeerMessage('t', (ctx) => { received.push(ctx.payload); });

    // Manually deliver the same envelope twice (simulating a retry that
    // arrives after the original was already processed).
    const env: PeerEnvelope = {
      v: 1,
      id: 'dedup-test-id',
      kind: 'msg',
      topic: 't',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: { dup: true },
      attempt: 1,
      deadline: Date.now() + 60_000,
    };
    const msg: Message = {
      id: env.id,
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: env.ts,
    };

    b.transport.deliver(msg);
    b.transport.deliver(msg);

    await jest.advanceTimersByTimeAsync(20);

    expect(received.length).toBe(1);

    a.peer.stop();
    b.peer.stop();
  });

  it('throws PeerSendTimeoutError after retries exhausted', async () => {
    // Transport that never delivers (black hole)
    const a = makeRig('a', { defaultTimeoutMs: 30 });
    a.cluster.membership.add({ id: 'b', status: 'ALIVE' });
    // No peer wired — sends go nowhere, no ack ever arrives

    const sendPromise = a.peer.sendToPeer('b', 't', { n: 4 }, {
      deliverySemantics: 'at-least-once',
      retries: 1,
    }).catch(e => e); // Catch to avoid unhandled rejection

    // Advance through all retry cycles (2 attempts × 30ms timeout each + backoff + buffer)
    await jest.advanceTimersByTimeAsync(1000);

    const result = await sendPromise;
    expect(result).toBeInstanceOf(PeerSendTimeoutError);

    a.peer.stop();
  }, 15_000);

  it('deadline check — envelope with expired deadline is dropped by receiver', async () => {
    const { a, b } = makeWiredPair();
    const received: any[] = [];
    b.peer.onPeerMessage('t', (ctx) => { received.push(ctx.payload); });

    // Deliver an envelope that has already expired
    const env: PeerEnvelope = {
      v: 1,
      id: 'expired-test',
      kind: 'msg',
      topic: 't',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: { expired: true },
      attempt: 1,
      deadline: Date.now() - 1000, // Already expired
    };
    const msg: Message = {
      id: env.id,
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: env.ts,
    };

    b.transport.deliver(msg);
    await jest.advanceTimersByTimeAsync(20);

    expect(received.length).toBe(0);

    a.peer.stop();
    b.peer.stop();
  });

  it('metrics: peer.message.dedup.count incremented on dedup', async () => {
    const { a, b } = makeWiredPair();
    b.peer.onPeerMessage('t', () => {});

    const env: PeerEnvelope = {
      v: 1,
      id: 'dedup-metric-id',
      kind: 'msg',
      topic: 't',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: {},
      attempt: 1,
      deadline: Date.now() + 60_000,
    };
    const msg: Message = {
      id: env.id,
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: env.ts,
    };

    b.transport.deliver(msg);
    b.transport.deliver(msg);
    b.transport.deliver(msg);

    await jest.advanceTimersByTimeAsync(20);

    // First delivery is not a dedup, second and third are
    expect(b.metrics.counter('peer.message.dedup.count', { topic: 't' }).get()).toBe(2);

    a.peer.stop();
    b.peer.stop();
  });

  it('metrics: peer.send.retry.count{outcome=ok} incremented on success', async () => {
    const { a, b } = makeWiredPair();
    b.peer.onPeerMessage('t', () => {});

    const sendPromise = a.peer.sendToPeer('b', 't', {}, {
      deliverySemantics: 'at-least-once',
      retries: 1,
    });

    await jest.advanceTimersByTimeAsync(100);
    await sendPromise;

    expect(a.metrics.counter('peer.send.retry.count', { topic: 't', outcome: 'ok' }).get()).toBe(1);

    a.peer.stop();
    b.peer.stop();
  });

  it('metrics: peer.send.retry.count{outcome=exhausted} incremented on exhaustion', async () => {
    const a = makeRig('a', { defaultTimeoutMs: 30 });
    a.cluster.membership.add({ id: 'b', status: 'ALIVE' });

    const sendPromise = a.peer.sendToPeer('b', 't', {}, {
      deliverySemantics: 'at-least-once',
      retries: 1,
    }).catch(() => {}); // Catch to avoid unhandled rejection

    // Advance through all retry cycles
    await jest.advanceTimersByTimeAsync(1000);
    await sendPromise;

    expect(a.metrics.counter('peer.send.retry.count', { topic: 't', outcome: 'exhausted' }).get()).toBe(1);

    a.peer.stop();
  }, 15_000);
});
