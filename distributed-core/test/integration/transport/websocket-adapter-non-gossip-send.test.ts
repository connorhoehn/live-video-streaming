import { WebSocketAdapter } from '../../../src/transport/adapters/WebSocketAdapter';
import { Message, MessageType, NodeId } from '../../../src/types';

/**
 * Bug 2 (v0.4.0, RFC §5/Appendix A):
 *
 * `WebSocketAdapter.send()` used to cast every `Message` to a `GossipMessage`
 * and call `gossipMessage.isBroadcast()` — which throws/returns nonsense for
 * plain Message-typed envelopes (PING/PONG/etc. with no `header`). The fixed
 * implementation must branch on the runtime shape and JSON-serialize plain
 * Message envelopes instead.
 */
describe('WebSocketAdapter — non-gossip Message send', () => {
  let serverAdapter: WebSocketAdapter;
  let clientAdapter: WebSocketAdapter;
  const serverNode: NodeId = { id: 'ws-server', address: '127.0.0.1', port: 0 };
  const clientNode: NodeId = { id: 'ws-client', address: '127.0.0.1', port: 0 };

  beforeEach(async () => {
    serverAdapter = new WebSocketAdapter(serverNode, {
      port: 0,
      host: '127.0.0.1',
      enableLogging: false,
      pingInterval: 60000
    });
    clientAdapter = new WebSocketAdapter(clientNode, {
      port: 0,
      host: '127.0.0.1',
      enableLogging: false,
      pingInterval: 60000
    });
    await serverAdapter.start();
    await clientAdapter.start();
  });

  afterEach(async () => {
    await clientAdapter.stop().catch(() => undefined);
    await serverAdapter.stop().catch(() => undefined);
  });

  it('delivers a PING Message envelope without throwing', async () => {
    // Read the OS-assigned port from getStats() (rebound after listen(0)).
    const serverStats = serverAdapter.getStats();
    expect(serverStats.port).toBeGreaterThan(0);
    const serverInfo = serverAdapter.getLocalNodeInfo();
    const serverTarget = {
      id: serverInfo.id,
      address: serverInfo.address,
      port: serverStats.port
    };

    // Open a client → server connection.
    await clientAdapter.connect(serverTarget);

    // Wait for server to receive the connection.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const received: Message[] = [];
    serverAdapter.onMessage((msg: Message) => {
      received.push(msg);
    });

    const pingMessage: Message = {
      id: 'ping-1',
      type: MessageType.PING,
      data: { sentAt: Date.now() },
      sender: clientNode,
      timestamp: Date.now()
    };

    // The buggy cast would throw here because plain Message has no
    // `isBroadcast()` method. The fix must branch and JSON-serialize.
    await expect(
      clientAdapter.send(pingMessage, serverTarget)
    ).resolves.not.toThrow();

    // Allow async message delivery to flush.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(received.length).toBeGreaterThanOrEqual(1);
    const got = received[0];
    expect(got.type).toBe(MessageType.PING);
    expect(got.id).toBe('ping-1');
  }, 10000);
});
