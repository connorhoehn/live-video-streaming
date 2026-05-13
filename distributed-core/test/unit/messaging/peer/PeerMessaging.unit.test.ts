/**
 * Unit tests for PeerMessaging (v0.4.3).
 *
 * Uses a hand-rolled MockTransport + MockClusterManager so the dispatcher's
 * envelope round-trips and error paths are exercised without spinning up
 * real cluster machinery.
 */

import { EventEmitter } from 'events';
import { Transport } from '../../../../src/transport/Transport';
import { Message, MessageType, NodeId } from '../../../../src/types';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';
import { PeerEnvelope } from '../../../../src/messaging/peer/types';
import {
  PeerNotFoundError,
  PeerNotAliveError,
  PeerBackpressureError,
  PeerHandlerError,
  PeerRequestTimeoutError,
  PeerDisconnectedError,
} from '../../../../src/common/errors';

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
  private nodeId: NodeId;

  constructor(nodeId: NodeId) {
    super();
    this.nodeId = nodeId;
  }

  async start(): Promise<void> {
    /* noop */
  }
  async stop(): Promise<void> {
    /* noop */
  }
  async send(message: Message, target: NodeId): Promise<void> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('mock-send-failed');
    }
    this.sent.push({ message, target });
    // Optionally deliver to wired peer
    if (this.peer && target.id === this.peer.nodeId.id) {
      // Use process.nextTick to mimic InMemoryAdapter's async semantics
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
  /** Synthetic delivery — simulates the transport receiving a message. */
  deliver(message: Message): void {
    for (const listener of [...this.msgListeners]) listener(message);
  }
}

class MockMembership extends EventEmitter {
  private members = new Map<string, MockMember>();
  add(m: MockMember): void {
    this.members.set(m.id, m);
  }
  setStatus(id: string, status: string): void {
    const m = this.members.get(id);
    if (m) m.status = status;
  }
  getMember(id: string): MockMember | undefined {
    return this.members.get(id);
  }
}

class MockClusterManager extends EventEmitter {
  public membership = new MockMembership();
}

function makeRig(localId: string) {
  const transport = new MockTransport({ id: localId, address: '127.0.0.1', port: 0 });
  const cluster = new MockClusterManager() as any;
  const peer = new PeerMessaging(localId, transport as any, cluster, {
    maxQueueSize: 4,
    defaultTimeoutMs: 200,
  });
  peer.start();
  return { transport, cluster: cluster as MockClusterManager, peer };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PeerMessaging', () => {
  describe('envelope construction', () => {
    it('wraps payload in a v=1 CUSTOM envelope on sendToPeer', async () => {
      const { transport, cluster, peer } = makeRig('a');
      cluster.membership.add({ id: 'b', status: 'ALIVE' });

      await peer.sendToPeer('b', 'app.hello', { x: 1 });

      expect(transport.sent.length).toBe(1);
      const sent = transport.sent[0];
      expect(sent.message.type).toBe(MessageType.CUSTOM);
      const env = sent.message.data as PeerEnvelope;
      expect(env.v).toBe(1);
      expect(env.kind).toBe('msg');
      expect(env.topic).toBe('app.hello');
      expect(env.from).toBe('a');
      expect(env.to).toBe('b');
      expect(env.payload).toEqual({ x: 1 });
      expect(typeof env.id).toBe('string');
      expect(typeof env.ts).toBe('number');

      peer.stop();
    });
  });

  describe('topic dispatch', () => {
    it('delivers msg envelopes to the matching topic handler', () => {
      const { transport, peer } = makeRig('b');

      const received: any[] = [];
      peer.onPeerMessage<any>('app.hello', (ctx) => {
        received.push(ctx);
      });

      const env: PeerEnvelope = {
        v: 1,
        id: 'env-1',
        kind: 'msg',
        topic: 'app.hello',
        from: 'a',
        to: 'b',
        ts: Date.now(),
        payload: { hi: true },
      };
      transport.deliver({
        id: 'env-1',
        type: MessageType.CUSTOM,
        data: env,
        sender: { id: 'a', address: '', port: 0 },
        timestamp: Date.now(),
      });

      expect(received.length).toBe(1);
      expect(received[0].from).toBe('a');
      expect(received[0].topic).toBe('app.hello');
      expect(received[0].payload).toEqual({ hi: true });

      peer.stop();
    });

    it('ignores non-CUSTOM messages', () => {
      const { transport, peer } = makeRig('b');
      const received: any[] = [];
      peer.onPeerMessage('app.hello', (ctx) => {
        received.push(ctx);
      });

      transport.deliver({
        id: 'gossip-1',
        type: MessageType.GOSSIP,
        data: { type: 'GOSSIP' },
        sender: { id: 'a', address: '', port: 0 },
        timestamp: Date.now(),
      });

      expect(received.length).toBe(0);
      peer.stop();
    });

    it('ignores envelopes with unsupported v', () => {
      const { transport, peer } = makeRig('b');
      const received: any[] = [];
      peer.onPeerMessage('app.hello', (ctx) => {
        received.push(ctx);
      });

      const env = {
        v: 999,
        id: 'env-1',
        kind: 'msg',
        topic: 'app.hello',
        from: 'a',
        to: 'b',
        ts: Date.now(),
        payload: { x: 1 },
      };
      transport.deliver({
        id: 'env-1',
        type: MessageType.CUSTOM,
        data: env,
        sender: { id: 'a', address: '', port: 0 },
        timestamp: Date.now(),
      });

      expect(received.length).toBe(0);
      peer.stop();
    });

    it('treats missing v as v=1 (defensive default)', () => {
      const { transport, peer } = makeRig('b');
      const received: any[] = [];
      peer.onPeerMessage('app.hello', (ctx) => {
        received.push(ctx);
      });

      // Pretend a sender on a slightly older binary forgot to set v.
      const env: any = {
        id: 'env-1',
        kind: 'msg',
        topic: 'app.hello',
        from: 'a',
        to: 'b',
        ts: Date.now(),
        payload: { x: 1 },
      };
      transport.deliver({
        id: 'env-1',
        type: MessageType.CUSTOM,
        data: env,
        sender: { id: 'a', address: '', port: 0 },
        timestamp: Date.now(),
      });

      expect(received.length).toBe(1);
      peer.stop();
    });
  });

  describe('membership integration (RFC §7)', () => {
    it('throws PeerNotFoundError for unknown peer', async () => {
      const { peer } = makeRig('a');
      await expect(peer.sendToPeer('ghost', 't', {})).rejects.toBeInstanceOf(PeerNotFoundError);
      peer.stop();
    });

    it('throws PeerNotAliveError for DEAD peer', async () => {
      const { cluster, peer } = makeRig('a');
      cluster.membership.add({ id: 'b', status: 'DEAD' });
      await expect(peer.sendToPeer('b', 't', {})).rejects.toBeInstanceOf(PeerNotAliveError);
      peer.stop();
    });

    it('refuses LEAVING peers by default', async () => {
      const { cluster, peer } = makeRig('a');
      cluster.membership.add({ id: 'b', status: 'LEAVING' });
      await expect(peer.sendToPeer('b', 't', {})).rejects.toBeInstanceOf(PeerNotAliveError);
      peer.stop();
    });

    it('allows LEAVING peers when allowLeaving:true', async () => {
      const { cluster, peer } = makeRig('a');
      cluster.membership.add({ id: 'b', status: 'LEAVING' });
      await expect(peer.sendToPeer('b', 't', {}, { allowLeaving: true })).resolves.toBeUndefined();
      peer.stop();
    });

    it('proceeds for SUSPECT peers (best-effort)', async () => {
      const { cluster, peer } = makeRig('a');
      cluster.membership.add({ id: 'b', status: 'SUSPECT' });
      await expect(peer.sendToPeer('b', 't', {})).resolves.toBeUndefined();
      peer.stop();
    });
  });

  describe('backpressure (RFC §8)', () => {
    it('throws PeerBackpressureError on overflow when fail-fast', async () => {
      const localId = 'a';
      const transport = new MockTransport({ id: localId, address: '', port: 0 });
      const cluster = new MockClusterManager() as any;
      // Slow transport: send returns a never-resolving promise
      transport.send = () => new Promise(() => {});
      const peer = new PeerMessaging(localId, transport as any, cluster, {
        maxQueueSize: 2,
        defaultOverflow: 'fail-fast',
      });
      peer.start();
      cluster.membership.add({ id: 'b', status: 'ALIVE' });

      // Fire 2 sends that will hang in the queue
      void peer.sendToPeer('b', 't', { i: 1 });
      void peer.sendToPeer('b', 't', { i: 2 });
      // Third should fail fast
      await expect(peer.sendToPeer('b', 't', { i: 3 })).rejects.toBeInstanceOf(PeerBackpressureError);

      peer.stop();
    });

    it('drop-oldest evicts the head and accepts the new envelope', async () => {
      const localId = 'a';
      const transport = new MockTransport({ id: localId, address: '', port: 0 });
      const cluster = new MockClusterManager() as any;
      transport.send = () => new Promise(() => {}); // hang
      const peer = new PeerMessaging(localId, transport as any, cluster, {
        maxQueueSize: 2,
        defaultOverflow: 'fail-fast',
      });
      peer.start();
      cluster.membership.add({ id: 'b', status: 'ALIVE' });

      void peer.sendToPeer('b', 't', { i: 1 });
      void peer.sendToPeer('b', 't', { i: 2 });
      // overflow option should evict, not throw
      void peer.sendToPeer('b', 't', { i: 3 }, { overflow: 'drop-oldest' });
      // Queue depth should remain at the cap.
      expect(peer.getOutboundQueueDepth('b')).toBe(2);

      peer.stop();
    });
  });

  describe('request/response', () => {
    it('round-trips a request via wired transport pair', async () => {
      // Build two PeerMessaging instances on wired mock transports.
      const tA = new MockTransport({ id: 'a', address: '', port: 0 });
      const tB = new MockTransport({ id: 'b', address: '', port: 0 });
      tA.peer = tB;
      tB.peer = tA;
      const cA = new MockClusterManager() as any;
      const cB = new MockClusterManager() as any;
      cA.membership.add({ id: 'b', status: 'ALIVE' });
      cB.membership.add({ id: 'a', status: 'ALIVE' });

      const pA = new PeerMessaging('a', tA as any, cA, { defaultTimeoutMs: 500 });
      const pB = new PeerMessaging('b', tB as any, cB, { defaultTimeoutMs: 500 });
      pA.start();
      pB.start();

      pB.onPeerRequest<{ x: number }, { y: number }>('app.echo', async (ctx) => {
        return { y: ctx.payload.x * 2 };
      });

      const reply = await pA.requestPeer<{ x: number }, { y: number }>('b', 'app.echo', { x: 21 });
      expect(reply).toEqual({ y: 42 });

      pA.stop();
      pB.stop();
    });

    it('rejects with PeerHandlerError when the remote handler throws', async () => {
      const tA = new MockTransport({ id: 'a', address: '', port: 0 });
      const tB = new MockTransport({ id: 'b', address: '', port: 0 });
      tA.peer = tB;
      tB.peer = tA;
      const cA = new MockClusterManager() as any;
      const cB = new MockClusterManager() as any;
      cA.membership.add({ id: 'b', status: 'ALIVE' });
      cB.membership.add({ id: 'a', status: 'ALIVE' });
      const pA = new PeerMessaging('a', tA as any, cA, { defaultTimeoutMs: 500 });
      const pB = new PeerMessaging('b', tB as any, cB, { defaultTimeoutMs: 500 });
      pA.start();
      pB.start();

      pB.onPeerRequest('boom', async () => {
        throw new Error('kapow');
      });

      await expect(pA.requestPeer('b', 'boom', {})).rejects.toBeInstanceOf(PeerHandlerError);

      pA.stop();
      pB.stop();
    });

    it('times out with PeerRequestTimeoutError when no reply', async () => {
      const tA = new MockTransport({ id: 'a', address: '', port: 0 });
      const tB = new MockTransport({ id: 'b', address: '', port: 0 });
      tA.peer = tB;
      tB.peer = tA;
      const cA = new MockClusterManager() as any;
      const cB = new MockClusterManager() as any;
      cA.membership.add({ id: 'b', status: 'ALIVE' });
      cB.membership.add({ id: 'a', status: 'ALIVE' });
      const pA = new PeerMessaging('a', tA as any, cA, { defaultTimeoutMs: 50 });
      const pB = new PeerMessaging('b', tB as any, cB, { defaultTimeoutMs: 50 });
      pA.start();
      pB.start();

      // No handler registered on B → returns 'no-handler' err envelope, but
      // delivery is still synchronous via wired transport so it surfaces as
      // PeerHandlerError, not a timeout. Use a hanging handler instead.
      pB.onPeerRequest('hang', () => new Promise(() => {}));

      await expect(pA.requestPeer('b', 'hang', {}, { timeoutMs: 30 })).rejects.toBeInstanceOf(
        PeerRequestTimeoutError,
      );

      pA.stop();
      pB.stop();
    });

    it('rejects pending requests with PeerDisconnectedError when peer departs', async () => {
      const { cluster, peer } = makeRig('a');
      cluster.membership.add({ id: 'b', status: 'ALIVE' });

      // Fire-and-forget a request — no peer to answer it.
      const promise = peer.requestPeer('b', 't', {}, { timeoutMs: 5000 });

      // Simulate cluster reporting the peer as departed.
      (cluster as any).emit('member-left', 'b');

      await expect(promise).rejects.toBeInstanceOf(PeerDisconnectedError);

      peer.stop();
    });
  });
});
