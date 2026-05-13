/**
 * Metrics tests for PeerMessaging (v0.4.4).
 *
 * Mirrors the ConfigManager.metrics.unit.test.ts pattern: build the
 * PeerMessaging with an optional MetricsRegistry, drive the metric-emitting
 * surfaces, then assert the registered counters/histograms reflect the activity.
 * Also asserts the no-registry path stays a no-op.
 */

import { EventEmitter } from 'events';
import { Transport } from '../../../../src/transport/Transport';
import { Message, MessageType, NodeId } from '../../../../src/types';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';
import { PeerEnvelope } from '../../../../src/messaging/peer/types';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

// ---------------------------------------------------------------------------
// Mocks (copied from PeerMessaging.unit.test.ts)
// ---------------------------------------------------------------------------

interface MockMember {
  id: string;
  status: string;
  metadata?: { address?: string; port?: number };
}

class MockTransport extends Transport {
  public sent: { message: Message; target: NodeId }[] = [];
  private msgListeners: Array<(m: Message) => void> = [];
  public peer: MockTransport | null = null;
  public failNextSend = false;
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

function makeRig(localId: string, opts?: { withMetrics: boolean }): Rig {
  const metrics = new MetricsRegistry(localId);
  const transport = new MockTransport({ id: localId, address: '127.0.0.1', port: 0 });
  const cluster = new MockClusterManager() as any;
  const peer = new PeerMessaging(localId, transport as any, cluster, {
    maxQueueSize: 4,
    defaultTimeoutMs: 200,
    metrics: opts?.withMetrics !== false ? metrics : undefined,
  });
  peer.start();
  return { transport, cluster: cluster as MockClusterManager, peer, metrics };
}

function makeWiredPair(opts?: { withMetrics: boolean }): {
  a: Rig;
  b: Rig;
} {
  const a = makeRig('a', opts);
  const b = makeRig('b', opts);
  a.transport.peer = b.transport;
  b.transport.peer = a.transport;
  a.cluster.membership.add({ id: 'b', status: 'ALIVE' });
  b.cluster.membership.add({ id: 'a', status: 'ALIVE' });
  return { a, b };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PeerMessaging metrics', () => {
  it('increments peer.message.sent.count{topic} on sendToPeer', async () => {
    const { peer, cluster, metrics } = makeRig('a');
    cluster.membership.add({ id: 'b', status: 'ALIVE' });

    await peer.sendToPeer('b', 'app.hello', { x: 1 });
    await peer.sendToPeer('b', 'app.hello', { x: 2 });
    await peer.sendToPeer('b', 'app.bye', { x: 3 });

    expect(metrics.counter('peer.message.sent.count', { topic: 'app.hello' }).get()).toBe(2);
    expect(metrics.counter('peer.message.sent.count', { topic: 'app.bye' }).get()).toBe(1);

    peer.stop();
  });

  it('increments peer.message.received.count{topic} on inbound msg', () => {
    const { transport, peer, metrics } = makeRig('b');

    peer.onPeerMessage('app.hello', () => {});

    const env: PeerEnvelope = {
      v: 1,
      id: 'env-1',
      kind: 'msg',
      topic: 'app.hello',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: {},
    };
    transport.deliver({
      id: 'env-1',
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: Date.now(),
    });
    transport.deliver({
      id: 'env-2',
      type: MessageType.CUSTOM,
      data: { ...env, id: 'env-2' },
      sender: { id: 'a', address: '', port: 0 },
      timestamp: Date.now(),
    });

    expect(metrics.counter('peer.message.received.count', { topic: 'app.hello' }).get()).toBe(2);

    peer.stop();
  });

  it('increments peer.request.count{topic,outcome:ok} and records duration on successful request', async () => {
    const { a, b } = makeWiredPair();

    b.peer.onPeerRequest<{ x: number }, { y: number }>('app.echo', async (ctx) => {
      return { y: ctx.payload.x * 2 };
    });

    const reply = await a.peer.requestPeer<{ x: number }, { y: number }>('b', 'app.echo', { x: 21 });
    expect(reply).toEqual({ y: 42 });

    expect(a.metrics.counter('peer.request.count', { topic: 'app.echo', outcome: 'ok' }).get()).toBe(1);

    const snap = a.metrics.histogram('peer.request.duration_ms', { topic: 'app.echo' }).getSnapshot();
    expect(snap.count).toBe(1);
    expect(snap.min).toBeGreaterThanOrEqual(0);

    a.peer.stop();
    b.peer.stop();
  });

  it('increments peer.request.count{outcome:error} when remote handler throws', async () => {
    const { a, b } = makeWiredPair();

    b.peer.onPeerRequest('boom', async () => {
      throw new Error('kapow');
    });

    await expect(a.peer.requestPeer('b', 'boom', {})).rejects.toThrow();

    expect(a.metrics.counter('peer.request.count', { topic: 'boom', outcome: 'error' }).get()).toBe(1);

    const snap = a.metrics.histogram('peer.request.duration_ms', { topic: 'boom' }).getSnapshot();
    expect(snap.count).toBe(1);

    a.peer.stop();
    b.peer.stop();
  });

  it('increments peer.request.count{outcome:timeout} when request times out', async () => {
    const { a, b } = makeWiredPair();

    b.peer.onPeerRequest('hang', () => new Promise(() => {}));

    await expect(
      a.peer.requestPeer('b', 'hang', {}, { timeoutMs: 30 }),
    ).rejects.toThrow();

    expect(a.metrics.counter('peer.request.count', { topic: 'hang', outcome: 'timeout' }).get()).toBe(1);

    a.peer.stop();
    b.peer.stop();
  });

  it('increments peer.request.count{outcome:disconnected} when peer departs', async () => {
    const { peer, cluster, metrics } = makeRig('a');
    cluster.membership.add({ id: 'b', status: 'ALIVE' });

    const promise = peer.requestPeer('b', 't', {}, { timeoutMs: 5000 });
    (cluster as any).emit('member-left', 'b');

    await expect(promise).rejects.toThrow();

    expect(metrics.counter('peer.request.count', { topic: 't', outcome: 'disconnected' }).get()).toBe(1);

    peer.stop();
  });

  it('increments peer.backpressure.count{mode:fail-fast} on queue overflow', async () => {
    const localId = 'a';
    const metrics = new MetricsRegistry(localId);
    const transport = new MockTransport({ id: localId, address: '', port: 0 });
    const cluster = new MockClusterManager() as any;
    transport.send = () => new Promise(() => {}); // hang
    const peer = new PeerMessaging(localId, transport as any, cluster, {
      maxQueueSize: 2,
      defaultOverflow: 'fail-fast',
      metrics,
    });
    peer.start();
    cluster.membership.add({ id: 'b', status: 'ALIVE' });

    void peer.sendToPeer('b', 't', { i: 1 });
    void peer.sendToPeer('b', 't', { i: 2 });
    await expect(peer.sendToPeer('b', 't', { i: 3 })).rejects.toThrow();

    expect(metrics.counter('peer.backpressure.count', { mode: 'fail-fast' }).get()).toBe(1);

    peer.stop();
  });

  it('increments peer.backpressure.count{mode:drop-oldest} on queue overflow', async () => {
    const localId = 'a';
    const metrics = new MetricsRegistry(localId);
    const transport = new MockTransport({ id: localId, address: '', port: 0 });
    const cluster = new MockClusterManager() as any;
    transport.send = () => new Promise(() => {}); // hang
    const peer = new PeerMessaging(localId, transport as any, cluster, {
      maxQueueSize: 2,
      defaultOverflow: 'fail-fast',
      metrics,
    });
    peer.start();
    cluster.membership.add({ id: 'b', status: 'ALIVE' });

    void peer.sendToPeer('b', 't', { i: 1 });
    void peer.sendToPeer('b', 't', { i: 2 });
    void peer.sendToPeer('b', 't', { i: 3 }, { overflow: 'drop-oldest' });

    expect(metrics.counter('peer.backpressure.count', { mode: 'drop-oldest' }).get()).toBe(1);

    peer.stop();
  });

  it('increments peer.envelope.decode.error.count on unsupported version', () => {
    const { transport, peer, metrics } = makeRig('b');

    const env = {
      v: 999,
      id: 'env-1',
      kind: 'msg',
      topic: 'app.hello',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: {},
    };
    transport.deliver({
      id: 'env-1',
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: Date.now(),
    });

    expect(metrics.counter('peer.envelope.decode.error.count').get()).toBe(1);

    peer.stop();
  });

  it('increments peer.envelope.decode.error.count on unknown kind', () => {
    const { transport, peer, metrics } = makeRig('b');

    const env = {
      v: 1,
      id: 'env-1',
      kind: 'bogus',
      topic: 'app.hello',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: {},
    };
    transport.deliver({
      id: 'env-1',
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: Date.now(),
    });

    expect(metrics.counter('peer.envelope.decode.error.count').get()).toBe(1);

    peer.stop();
  });

  it('increments peer.handler.error.count{topic} when a sync handler throws', () => {
    const { transport, peer, metrics } = makeRig('b');

    peer.onPeerMessage('fail', () => {
      throw new Error('sync-boom');
    });

    const env: PeerEnvelope = {
      v: 1,
      id: 'env-1',
      kind: 'msg',
      topic: 'fail',
      from: 'a',
      to: 'b',
      ts: Date.now(),
      payload: {},
    };
    transport.deliver({
      id: 'env-1',
      type: MessageType.CUSTOM,
      data: env,
      sender: { id: 'a', address: '', port: 0 },
      timestamp: Date.now(),
    });

    expect(metrics.counter('peer.handler.error.count', { topic: 'fail' }).get()).toBe(1);

    peer.stop();
  });

  it('does not register any peer.* metrics when no registry is passed', async () => {
    const { a, b } = makeWiredPair({ withMetrics: false });

    b.peer.onPeerRequest<{ x: number }, { y: number }>('app.echo', async (ctx) => {
      return { y: ctx.payload.x * 2 };
    });

    await a.peer.sendToPeer('b', 'app.hello', { x: 1 });
    await a.peer.requestPeer<{ x: number }, { y: number }>('b', 'app.echo', { x: 21 });

    const names = a.metrics.getMetricNames();
    expect(names.filter((n) => n.startsWith('peer.'))).toHaveLength(0);

    a.peer.stop();
    b.peer.stop();
  });
});
