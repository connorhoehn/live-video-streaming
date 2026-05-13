/**
 * Unit tests for transport-level native backpressure in PeerMessaging.
 *
 * Exercises the Transport.supportsPeerBackpressure() / getOutboundBufferSize()
 * integration added in v0.5.2. Uses the same mock pattern from other peer tests.
 */

import { EventEmitter } from 'events';
import { Transport } from '../../../../src/transport/Transport';
import { Message, MessageType, NodeId } from '../../../../src/types';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';
import { PeerBackpressureError } from '../../../../src/common/errors';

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
  private nodeId: NodeId;
  /** Simulate transport buffer size returned by getOutboundBufferSize. */
  public simulatedBufferSize: number | undefined = undefined;
  /** Whether this transport reports backpressure support. */
  public backpressureSupported = false;

  constructor(nodeId: NodeId) {
    super();
    this.nodeId = nodeId;
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async send(message: Message, target: NodeId): Promise<void> {
    this.sent.push({ message, target });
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

  supportsPeerBackpressure(): boolean {
    return this.backpressureSupported;
  }
  getOutboundBufferSize(_target: NodeId): number | undefined {
    return this.simulatedBufferSize;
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

function setup(opts?: {
  maxQueueSize?: number;
  maxTransportBufferBytes?: number;
  defaultOverflow?: 'fail-fast' | 'drop-oldest';
}) {
  const nodeA: NodeId = { id: 'node-a', address: '127.0.0.1', port: 4001 };
  const nodeB: NodeId = { id: 'node-b', address: '127.0.0.1', port: 4002 };

  const transport = new MockTransport(nodeA);
  const cluster = new MockClusterManager();
  cluster.membership.add({ id: 'node-b', status: 'ALIVE', metadata: { address: '127.0.0.1', port: 4002 } });

  const pm = new PeerMessaging(
    'node-a',
    transport as unknown as Transport,
    cluster as any,
    {
      maxQueueSize: opts?.maxQueueSize ?? 1000,
      maxTransportBufferBytes: opts?.maxTransportBufferBytes ?? 1024, // low for testing
      defaultOverflow: opts?.defaultOverflow ?? 'fail-fast',
    },
  );
  pm.start();
  return { transport, cluster, pm };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PeerMessaging transport backpressure', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('sends normally when transport does not support backpressure', async () => {
    const { transport, pm } = setup();
    transport.backpressureSupported = false;
    transport.simulatedBufferSize = 999_999; // huge, but ignored

    await pm.sendToPeer('node-b', 'test.topic', { x: 1 });
    expect(transport.sent).toHaveLength(1);
    pm.stop();
  });

  test('sends normally when transport buffer is below threshold', async () => {
    const { transport, pm } = setup({ maxTransportBufferBytes: 1024 });
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = 512; // below 1024

    await pm.sendToPeer('node-b', 'test.topic', { x: 1 });
    expect(transport.sent).toHaveLength(1);
    pm.stop();
  });

  test('sends normally when transport returns undefined buffer size', async () => {
    const { transport, pm } = setup({ maxTransportBufferBytes: 1024 });
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = undefined;

    await pm.sendToPeer('node-b', 'test.topic', { x: 1 });
    expect(transport.sent).toHaveLength(1);
    pm.stop();
  });

  test('throws PeerBackpressureError in fail-fast when buffer exceeds threshold', async () => {
    const { transport, pm } = setup({
      maxTransportBufferBytes: 1024,
      defaultOverflow: 'fail-fast',
    });
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = 2048; // above 1024

    await expect(pm.sendToPeer('node-b', 'test.topic', { x: 1 }))
      .rejects.toThrow(PeerBackpressureError);
    pm.stop();
  });

  test('emits peer-backpressure event with source=transport in fail-fast', async () => {
    const { transport, pm } = setup({
      maxTransportBufferBytes: 1024,
      defaultOverflow: 'fail-fast',
    });
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = 2048;

    const events: any[] = [];
    pm.on('peer-backpressure', (e) => events.push(e));

    await expect(pm.sendToPeer('node-b', 'test.topic', { x: 1 }))
      .rejects.toThrow();

    expect(events).toHaveLength(1);
    expect(events[0].source).toBe('transport');
    expect(events[0].bufferBytes).toBe(2048);
    pm.stop();
  });

  test('drop-oldest mode drops when transport buffer exceeds threshold', async () => {
    const { transport, pm } = setup({
      maxTransportBufferBytes: 1024,
      defaultOverflow: 'drop-oldest',
    });
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = 2048;

    const events: any[] = [];
    pm.on('peer-backpressure', (e) => events.push(e));

    // Should not throw in drop-oldest mode
    await pm.sendToPeer('node-b', 'test.topic', { x: 1 });
    expect(transport.sent).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe('transport');
    expect(events[0].mode).toBe('drop-oldest');
    pm.stop();
  });

  test('in-memory queue backpressure still works independently', async () => {
    const { transport, pm } = setup({
      maxQueueSize: 1,
      maxTransportBufferBytes: 999_999, // high — won't trigger transport BP
      defaultOverflow: 'fail-fast',
    });
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = 0;

    // First send fills the queue (queue.length becomes 1 during send)
    // Make send block to keep the queue occupied
    let resolveSend!: () => void;
    const sendPromise = new Promise<void>(r => { resolveSend = r; });
    const origSend = transport.send.bind(transport);
    transport.send = async (msg: Message, target: NodeId) => {
      origSend(msg, target);
      await sendPromise;
    };

    const p1 = pm.sendToPeer('node-b', 'test.topic', { x: 1 });

    // Wait for p1 to enter the queue
    await jest.advanceTimersByTimeAsync(10);

    // Second send should hit queue-level backpressure
    await expect(pm.sendToPeer('node-b', 'test.topic', { x: 2 }))
      .rejects.toThrow(PeerBackpressureError);

    resolveSend();
    await p1;
    pm.stop();
  });

  test('transport backpressure check is skipped for self-send (loopback)', async () => {
    const nodeA: NodeId = { id: 'node-a', address: '127.0.0.1', port: 4001 };
    const transport = new MockTransport(nodeA);
    transport.backpressureSupported = true;
    transport.simulatedBufferSize = 999_999;

    const cluster = new MockClusterManager();
    const pm = new PeerMessaging(
      'node-a',
      transport as unknown as Transport,
      cluster as any,
      { maxTransportBufferBytes: 1024 },
    );
    pm.start();

    // Self-send skips _assertPeerSendable, and getMember returns undefined
    // for self — transport BP check guards with `if (member)`.
    await pm.sendToPeer('node-a', 'test.topic', { x: 1 });
    expect(transport.sent).toHaveLength(1);
    pm.stop();
  });
});
