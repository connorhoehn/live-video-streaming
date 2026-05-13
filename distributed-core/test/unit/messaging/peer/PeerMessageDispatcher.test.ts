import { PeerMessageDispatcher } from '../../../../src/messaging/peer/PeerMessageDispatcher';

describe('PeerMessageDispatcher', () => {
  function createMockPeerMessaging() {
    const messageSubscriptions = new Map<string, Function[]>();
    const requestSubscriptions = new Map<string, Function>();

    return {
      onPeerMessage: jest.fn((topic: string, handler: Function) => {
        if (!messageSubscriptions.has(topic)) {
          messageSubscriptions.set(topic, []);
        }
        messageSubscriptions.get(topic)!.push(handler);
        return () => {
          const handlers = messageSubscriptions.get(topic);
          if (handlers) {
            const idx = handlers.indexOf(handler);
            if (idx >= 0) handlers.splice(idx, 1);
          }
        };
      }),
      onPeerRequest: jest.fn((topic: string, handler: Function) => {
        requestSubscriptions.set(topic, handler);
        return () => {
          if (requestSubscriptions.get(topic) === handler) {
            requestSubscriptions.delete(topic);
          }
        };
      }),
      // Test helpers to simulate incoming messages
      _simulateMessage(topic: string, payload: unknown, from: string) {
        const handlers = messageSubscriptions.get(topic) ?? [];
        for (const h of handlers) {
          h({ payload, from, topic, envelope: { payload, from, topic } });
        }
      },
      async _simulateRequest(topic: string, payload: unknown, from: string) {
        const handler = requestSubscriptions.get(topic);
        if (!handler) throw new Error(`No handler for ${topic}`);
        return handler({ payload, from, topic, envelope: { payload, from, topic } });
      },
      _messageSubscriptions: messageSubscriptions,
      _requestSubscriptions: requestSubscriptions,
    };
  }

  it('registers and dispatches fire-and-forget message handlers', () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });

    const received: any[] = [];
    dispatcher.handle('MUTATION', (payload, from) => {
      received.push({ payload, from });
    });
    dispatcher.start();

    peer._simulateMessage('MUTATION', { key: 'x' }, 'node-2');
    expect(received).toEqual([{ payload: { key: 'x' }, from: 'node-2' }]);
  });

  it('registers and dispatches request/response handlers', async () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });

    dispatcher.handleRequest('DIGEST', (payload: any, from) => {
      return { digest: 'abc', requestedBy: from };
    });
    dispatcher.start();

    const result = await peer._simulateRequest('DIGEST', { table: 't' }, 'node-3');
    expect(result).toEqual({ digest: 'abc', requestedBy: 'node-3' });
  });

  it('stop() unsubscribes all handlers', () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });

    dispatcher.handle('TOPIC_A', () => {});
    dispatcher.handleRequest('TOPIC_B', () => 'ok');
    dispatcher.start();

    expect(peer._messageSubscriptions.get('TOPIC_A')!.length).toBe(1);
    expect(peer._requestSubscriptions.has('TOPIC_B')).toBe(true);

    dispatcher.stop();

    expect(peer._messageSubscriptions.get('TOPIC_A')!.length).toBe(0);
    expect(peer._requestSubscriptions.has('TOPIC_B')).toBe(false);
  });

  it('getRegisteredTopics returns all topics', () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });

    dispatcher.handle('A', () => {});
    dispatcher.handle('B', () => {});
    dispatcher.handleRequest('C', () => 'x');

    expect(dispatcher.getRegisteredTopics().sort()).toEqual(['A', 'B', 'C']);
  });

  it('removeHandler removes a handler', () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });

    dispatcher.handle('X', () => {});
    expect(dispatcher.removeHandler('X')).toBe(true);
    expect(dispatcher.getRegisteredTopics()).toEqual([]);
  });

  it('start() is idempotent', () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });
    dispatcher.handle('T', () => {});
    dispatcher.start();
    dispatcher.start(); // second call should not double-subscribe
    expect(peer.onPeerMessage).toHaveBeenCalledTimes(1);
  });

  it('handle() returns this for chaining', () => {
    const peer = createMockPeerMessaging();
    const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer as any });
    const result = dispatcher.handle('A', () => {}).handleRequest('B', () => 'ok');
    expect(result).toBe(dispatcher);
  });
});
