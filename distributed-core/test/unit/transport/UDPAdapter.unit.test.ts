/**
 * Unit tests for `UDPAdapter` — pure methods that do not require a bound socket.
 *
 * Covers:
 *   - getLocalNodeInfo: returns the nodeId supplied to the constructor
 *   - getConnectedNodes: returns [] when no connections have been made
 *   - getStats: correct defaults before start()
 *   - onMessage / removeMessageListener: handler registration and de-registration
 *   - stop(): no-op when not started (no error thrown)
 *   - Constructor defaults: port, host, maxPacketSize, etc.
 *
 * No real dgram socket is created — none of these paths call start().
 */

import { UDPAdapter } from '../../../src/transport/adapters/UDPAdapter';
import { MessageType } from '../../../src/types';
import type { NodeId, Message } from '../../../src/types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeNodeId(id = 'node-1'): NodeId {
  return { id, address: '127.0.0.1', port: 0 };
}

function makeMessage(): Message {
  return {
    id: 'msg-1',
    type: MessageType.CUSTOM,
    data: { value: 42 },
    sender: makeNodeId(),
    timestamp: Date.now(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('UDPAdapter (pre-socket methods)', () => {
  let adapter: UDPAdapter;
  const nodeId = makeNodeId();

  beforeEach(() => {
    adapter = new UDPAdapter(nodeId, { enableLogging: false });
  });

  // ─── getLocalNodeInfo ──────────────────────────────────────────────────

  describe('getLocalNodeInfo', () => {
    it('returns the nodeId passed to the constructor', () => {
      expect(adapter.getLocalNodeInfo()).toBe(nodeId);
    });

    it('is stable across multiple calls', () => {
      expect(adapter.getLocalNodeInfo()).toBe(adapter.getLocalNodeInfo());
    });
  });

  // ─── getConnectedNodes ────────────────────────────────────────────────

  describe('getConnectedNodes', () => {
    it('returns an empty array before any messages are exchanged', () => {
      expect(adapter.getConnectedNodes()).toEqual([]);
    });
  });

  // ─── getStats ─────────────────────────────────────────────────────────

  describe('getStats', () => {
    it('reports isStarted=false before start()', () => {
      const stats = adapter.getStats();
      expect(stats.isStarted).toBe(false);
    });

    it('reports zero active connections before start()', () => {
      const stats = adapter.getStats();
      expect(stats.activeConnections).toBe(0);
      expect(stats.reachableNodes).toBe(0);
      expect(stats.totalConnections).toBe(0);
    });

    it('reflects the port and host options', () => {
      const custom = new UDPAdapter(makeNodeId('n2'), { port: 9090, host: '10.0.0.1', enableLogging: false });
      const stats = custom.getStats();
      expect(stats.port).toBe(9090);
      expect(stats.host).toBe('10.0.0.1');
    });

    it('reflects multicast and broadcast flags', () => {
      const mc = new UDPAdapter(makeNodeId('n3'), { enableMulticast: true, enableBroadcast: false, enableLogging: false });
      const stats = mc.getStats();
      expect(stats.multicastEnabled).toBe(true);
      expect(stats.broadcastEnabled).toBe(false);
    });

    it('has zero packet stats before any traffic', () => {
      const stats = adapter.getStats();
      expect(stats.packetStats.totalSent).toBe(0);
      expect(stats.packetStats.totalReceived).toBe(0);
    });
  });

  // ─── Constructor defaults ─────────────────────────────────────────────

  describe('constructor defaults', () => {
    it('defaults to port 8080', () => {
      const a = new UDPAdapter(makeNodeId('nx'), { enableLogging: false });
      expect(a.getStats().port).toBe(8080);
    });

    it('defaults to host 0.0.0.0', () => {
      const a = new UDPAdapter(makeNodeId('nx'), { enableLogging: false });
      expect(a.getStats().host).toBe('0.0.0.0');
    });

    it('defaults multicast and broadcast to false', () => {
      const a = new UDPAdapter(makeNodeId('nx'), { enableLogging: false });
      const stats = a.getStats();
      expect(stats.multicastEnabled).toBe(false);
      expect(stats.broadcastEnabled).toBe(false);
    });
  });

  // ─── onMessage / removeMessageListener ────────────────────────────────

  describe('onMessage / removeMessageListener', () => {
    it('registers a handler that can be removed', () => {
      const calls: Message[] = [];
      const handler = (m: Message) => calls.push(m);

      adapter.onMessage(handler);
      // Inject a message directly via the private handler set
      const handlers: Set<(m: Message) => void> = (adapter as any).messageHandlers;
      expect(handlers.has(handler)).toBe(true);

      adapter.removeMessageListener(handler);
      expect(handlers.has(handler)).toBe(false);
    });

    it('can register multiple handlers without clobbering earlier ones', () => {
      const h1 = (_m: Message) => {};
      const h2 = (_m: Message) => {};
      adapter.onMessage(h1);
      adapter.onMessage(h2);

      const handlers: Set<(m: Message) => void> = (adapter as any).messageHandlers;
      expect(handlers.has(h1)).toBe(true);
      expect(handlers.has(h2)).toBe(true);
    });

    it('removeMessageListener is a no-op for an unregistered handler', () => {
      const orphan = (_m: Message) => {};
      expect(() => adapter.removeMessageListener(orphan)).not.toThrow();
    });
  });

  // ─── stop() when not started ──────────────────────────────────────────

  describe('stop()', () => {
    it('resolves without throwing when called before start()', async () => {
      await expect(adapter.stop()).resolves.toBeUndefined();
    });

    it('is idempotent — calling stop() twice without start() does not throw', async () => {
      await adapter.stop();
      await expect(adapter.stop()).resolves.toBeUndefined();
    });
  });
});

// ─── Socket lifecycle tests ───────────────────────────────────────────────

describe('UDPAdapter (socket lifecycle)', () => {
  let adapter: UDPAdapter;

  afterEach(async () => {
    if (adapter) {
      await adapter.stop();
    }
  });

  describe('start()', () => {
    it('binds the UDP socket and transitions isStarted to true', async () => {
      adapter = new UDPAdapter(makeNodeId('start-1'), { port: 0, enableLogging: false });
      expect(adapter.getStats().isStarted).toBe(false);
      await adapter.start();
      expect(adapter.getStats().isStarted).toBe(true);
    });

    it('emits "started" event with port and host info', async () => {
      adapter = new UDPAdapter(makeNodeId('start-2'), { port: 0, enableLogging: false });
      const startedEvents: any[] = [];
      adapter.on('started', (data) => startedEvents.push(data));

      await adapter.start();

      expect(startedEvents).toHaveLength(1);
      expect(startedEvents[0]).toMatchObject({
        host: '0.0.0.0',
        multicast: false
      });
      expect(typeof startedEvents[0].port).toBe('number');
    });

    it('is idempotent — calling start() twice does nothing on second call', async () => {
      adapter = new UDPAdapter(makeNodeId('start-3'), { port: 0, enableLogging: false });
      await adapter.start();
      const port1 = adapter.getStats().port;

      await adapter.start();
      const port2 = adapter.getStats().port;

      expect(port2).toBe(port1);
    });

    it('enables broadcast when enableBroadcast option is true', async () => {
      adapter = new UDPAdapter(makeNodeId('bc-node'), {
        port: 0,
        enableBroadcast: true,
        enableLogging: false
      });

      await adapter.start();
      expect(adapter.getStats().broadcastEnabled).toBe(true);
    });
  });

  describe('stop()', () => {
    it('closes the socket and transitions isStarted to false', async () => {
      adapter = new UDPAdapter(makeNodeId('stop-1'), { port: 0, enableLogging: false });
      await adapter.start();
      expect(adapter.getStats().isStarted).toBe(true);

      await adapter.stop();
      expect(adapter.getStats().isStarted).toBe(false);
    });

    it('emits "stopped" event', async () => {
      adapter = new UDPAdapter(makeNodeId('stop-2'), { port: 0, enableLogging: false });
      await adapter.start();

      const stoppedEvents: any[] = [];
      adapter.on('stopped', () => stoppedEvents.push(true));

      await adapter.stop();
      expect(stoppedEvents).toHaveLength(1);
    });

    it('is idempotent — calling stop() twice does not throw', async () => {
      adapter = new UDPAdapter(makeNodeId('stop-3'), { port: 0, enableLogging: false });
      await adapter.start();
      await adapter.stop();
      await expect(adapter.stop()).resolves.toBeUndefined();
    });
  });
});

// ─── Message sending tests ────────────────────────────────────────────────

describe('UDPAdapter (message sending)', () => {
  let sender: UDPAdapter;
  let receiver: UDPAdapter;
  let senderNode: NodeId;
  let receiverNode: NodeId;

  beforeEach(async () => {
    // Create fresh NodeIds for each test to avoid port conflicts
    senderNode = { id: `sender-${Date.now()}`, address: '127.0.0.1', port: 0 };
    receiverNode = { id: `receiver-${Date.now()}`, address: '127.0.0.1', port: 0 };

    receiver = new UDPAdapter(receiverNode, {
      port: 0,
      enableLogging: false,
      retryConfig: {
        maxRetries: 1,
        baseDelay: 10,
        timeout: 500
      }
    });
    await receiver.start();

    const receiverPort = receiver.getStats().port;

    sender = new UDPAdapter(senderNode, {
      port: 0,
      enableLogging: false,
      retryConfig: {
        maxRetries: 1,
        baseDelay: 10,
        timeout: 500
      }
    });
    await sender.start();

    // Update receiver node with actual bound port
    receiverNode.port = receiverPort;
  });

  afterEach(async () => {
    if (sender) await sender.stop();
    if (receiver) await receiver.stop();
  });

  describe('send()', () => {
    it('throws if adapter is not started', async () => {
      const stopped = new UDPAdapter(makeNodeId('stopped'), { enableLogging: false });
      const msg = makeMessage();

      await expect(stopped.send(msg, receiverNode)).rejects.toThrow('not started');
    });

    it('delivers a message to the target node', async () => {
      jest.setTimeout(10000);
      const received: Message[] = [];
      receiver.onMessage((m) => received.push(m));

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      // Wait a tick for UDP delivery
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(received).toHaveLength(1);
      expect(received[0].id).toBe(msg.id);
      expect(received[0].data).toEqual(msg.data);
    });

    it('emits "message-sent" event on successful send', async () => {
      const sentEvents: any[] = [];
      sender.on('message-sent', (data) => sentEvents.push(data));

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      expect(sentEvents).toHaveLength(1);
      expect(sentEvents[0].target.id).toBe(receiverNode.id);
      expect(sentEvents[0].message.id).toBe(msg.id);
    });

    it('updates connection stats after send', async () => {
      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      const stats = sender.getStats();
      expect(stats.activeConnections).toBeGreaterThan(0);
      expect(stats.packetStats.totalSent).toBe(1);
    });

    it('throws if message packet exceeds maxPacketSize', async () => {
      const tinyAdapter = new UDPAdapter(makeNodeId('tiny'), {
        port: 0,
        maxPacketSize: 50,
        enableLogging: false,
        retryConfig: { maxRetries: 1, baseDelay: 1, timeout: 200 }
      });
      await tinyAdapter.start();

      const hugeMsg = makeMessage();
      hugeMsg.data = { payload: 'x'.repeat(10000) };

      await expect(tinyAdapter.send(hugeMsg, receiverNode)).rejects.toThrow('too large');
      await tinyAdapter.stop();
    });
  });

  describe('broadcast()', () => {
    it('throws if adapter is not started', async () => {
      const stopped = new UDPAdapter(makeNodeId('stopped'), { enableLogging: false });
      const msg = makeMessage();

      await expect(stopped.broadcast(msg)).rejects.toThrow('not started');
    });

    it('throws if broadcasting is not enabled', async () => {
      const noBc = new UDPAdapter(makeNodeId('no-bc'), {
        port: 0,
        enableBroadcast: false,
        enableMulticast: false,
        enableLogging: false
      });
      await noBc.start();

      const msg = makeMessage();
      await expect(noBc.broadcast(msg)).rejects.toThrow('not enabled');
      await noBc.stop();
    });

    it('sends via broadcast when enableBroadcast is true', async () => {
      const bcSender = new UDPAdapter(makeNodeId('bc-sender'), {
        port: 0,
        enableBroadcast: true,
        enableLogging: false
      });
      await bcSender.start();

      const bcEvents: any[] = [];
      bcSender.on('broadcast-sent', (data) => bcEvents.push(data));

      const msg = makeMessage();
      await bcSender.broadcast(msg);

      expect(bcEvents).toHaveLength(1);
      expect(bcEvents[0].message.id).toBe(msg.id);
      await bcSender.stop();
    });
  });

  describe('message reception', () => {
    it('emits "message-received" event when a message arrives', async () => {
      const receivedEvents: any[] = [];
      receiver.on('message-received', (data) => receivedEvents.push(data));

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(receivedEvents.length).toBeGreaterThan(0);
      expect(receivedEvents[0].message.id).toBe(msg.id);
    });

    it('updates connection stats for received packets', async () => {
      receiver.onMessage(() => {});

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      await new Promise(resolve => setTimeout(resolve, 50));

      const stats = receiver.getStats();
      expect(stats.packetStats.totalReceived).toBeGreaterThan(0);
    });

    it('invokes all registered message handlers', async () => {
      const calls1: Message[] = [];
      const calls2: Message[] = [];

      receiver.onMessage((m) => calls1.push(m));
      receiver.onMessage((m) => calls2.push(m));

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(calls1).toHaveLength(1);
      expect(calls2).toHaveLength(1);
      expect(calls1[0].id).toBe(msg.id);
      expect(calls2[0].id).toBe(msg.id);
    });

    it('emits handler-error if a handler throws', async () => {
      const errorEvents: any[] = [];
      receiver.on('handler-error', (data) => errorEvents.push(data));

      receiver.onMessage(() => {
        throw new Error('handler boom');
      });

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(errorEvents.length).toBeGreaterThan(0);
      expect(errorEvents[0].error.message).toBe('handler boom');
    });

    it('marks connection as reachable after successful message exchange', async () => {
      receiver.onMessage(() => {});

      const msg = makeMessage();
      await sender.send(msg, receiverNode);

      await new Promise(resolve => setTimeout(resolve, 50));

      const connectedNodes = receiver.getConnectedNodes();
      expect(connectedNodes.length).toBeGreaterThan(0);
      expect(connectedNodes[0].id).toBe(senderNode.id);
    });
  });
});

// ─── Error handling tests ─────────────────────────────────────────────────

describe('UDPAdapter (error handling)', () => {
  let adapter: UDPAdapter;

  afterEach(async () => {
    if (adapter) {
      await adapter.stop();
    }
  });

  it('emits "message-parse-error" when receiving malformed packet', async () => {
    adapter = new UDPAdapter(makeNodeId('parse-test'), {
      port: 0,
      enableLogging: false
    });
    await adapter.start();

    const errorEvents: any[] = [];
    adapter.on('message-parse-error', (data) => errorEvents.push(data));

    // Inject malformed data directly to the private handleMessage
    const badBuffer = Buffer.from('not json', 'utf8');
    const fakeRinfo = { address: '127.0.0.1', port: 9999, family: 'IPv4', size: badBuffer.length };
    (adapter as any).handleMessage(badBuffer, fakeRinfo);

    expect(errorEvents).toHaveLength(1);
  });

  it('updates connection stats correctly over multiple sends', async () => {
    const receiver = new UDPAdapter(makeNodeId('stats-receiver'), {
      port: 0,
      enableLogging: false
    });
    await receiver.start();

    adapter = new UDPAdapter(makeNodeId('stats-sender'), {
      port: 0,
      enableLogging: false
    });
    await adapter.start();

    const receiverNodeId = {
      id: 'stats-receiver',
      address: '127.0.0.1',
      port: receiver.getStats().port
    };

    // Send multiple messages
    for (let i = 0; i < 3; i++) {
      await adapter.send(makeMessage(), receiverNodeId);
    }

    const stats = adapter.getStats();
    expect(stats.packetStats.totalSent).toBe(3);
    expect(stats.activeConnections).toBe(1);

    await receiver.stop();
  });
});
