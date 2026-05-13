import { EventEmitter } from 'events';
import { MessageRouter } from '../../../../src/gateway/routing/MessageRouter';
import { Transport } from '../../../../src/transport/Transport';
import { PresenceManager } from '../../../../src/gateway/presence/PresenceManager';
import { ChannelManager } from '../../../../src/gateway/channel/ChannelManager';
import { PubSubManager } from '../../../../src/gateway/pubsub/PubSubManager';
import { Message, MessageType } from '../../../../src/types';

// Mock dependencies
class MockTransport extends EventEmitter {
  private sentMessages: Array<{ msg: Message; target: any }> = [];

  async send(msg: Message, target: any): Promise<void> {
    this.sentMessages.push({ msg, target });
  }

  getLocalNodeInfo(): any {
    return { id: 'node-1', address: '127.0.0.1', port: 9000 };
  }

  getSentMessages() {
    return this.sentMessages;
  }

  clearSentMessages() {
    this.sentMessages = [];
  }
}

class MockPresenceManager {
  private clients: Map<string, { nodeId: string; metadata?: any }> = new Map();

  getClientNode(clientId: string): string | undefined {
    return this.clients.get(clientId)?.nodeId;
  }

  getClient(clientId: string): any {
    const client = this.clients.get(clientId);
    if (!client) return undefined;
    return { clientId, nodeId: client.nodeId, metadata: client.metadata };
  }

  getOnlineClients(): any[] {
    const entries: any[] = [];
    for (const [clientId, data] of this.clients) {
      entries.push({ clientId, nodeId: data.nodeId, metadata: data.metadata || {} });
    }
    return entries;
  }

  // Test helper
  addClient(clientId: string, nodeId: string, metadata?: any) {
    this.clients.set(clientId, { nodeId, metadata });
  }
}

class MockChannelManager {
  private broadcasts: Array<{ channelId: string; message: any; excludeClientId?: string }> = [];

  async broadcastToChannel(channelId: string, message: any, excludeClientId?: string): Promise<void> {
    this.broadcasts.push({ channelId, message, excludeClientId });
  }

  getBroadcasts() {
    return this.broadcasts;
  }

  clearBroadcasts() {
    this.broadcasts = [];
  }
}

class MockPubSubManager {
  private publishes: Array<{ topic: string; payload: any }> = [];

  async publish(topic: string, payload: any): Promise<void> {
    this.publishes.push({ topic, payload });
  }

  getPublishes() {
    return this.publishes;
  }

  clearPublishes() {
    this.publishes = [];
  }
}

describe('MessageRouter', () => {
  let transport: MockTransport;
  let presence: MockPresenceManager;
  let channels: MockChannelManager;
  let pubsub: MockPubSubManager;
  let router: MessageRouter;

  beforeEach(() => {
    transport = new MockTransport();
    presence = new MockPresenceManager();
    channels = new MockChannelManager();
    pubsub = new MockPubSubManager();
    router = new MessageRouter(
      'node-1',
      transport as any,
      presence as any,
      channels as any,
      pubsub as any
    );
  });

  describe('sendToClient', () => {
    it('emits local-delivery for local clients', async () => {
      const listener = jest.fn();
      router.on('local-delivery', listener);
      presence.addClient('client-1', 'node-1');
      const result = await router.sendToClient('client-1', { text: 'hello' });
      expect(result).toBe(true);
      expect(listener).toHaveBeenCalledWith({ clientId: 'client-1', message: { text: 'hello' } });
    });

    it('sends via transport for remote clients', async () => {
      presence.addClient('client-2', 'node-2', { address: '127.0.0.1', port: 9001 });
      const result = await router.sendToClient('client-2', { text: 'hello' });
      expect(result).toBe(true);
      const sent = transport.getSentMessages();
      expect(sent).toHaveLength(1);
      expect(sent[0].msg.data.clientId).toBe('client-2');
      expect(sent[0].msg.data.message).toEqual({ text: 'hello' });
      expect(sent[0].target.id).toBe('node-2');
    });

    it('returns false if client not found', async () => {
      const result = await router.sendToClient('nonexistent', { text: 'hello' });
      expect(result).toBe(false);
    });

    it('emits delivery-failed event if client not found', async () => {
      const listener = jest.fn();
      router.on('delivery-failed', listener);
      await router.sendToClient('nonexistent', { text: 'hello' });
      expect(listener).toHaveBeenCalledWith({ target: 'nonexistent', reason: 'client-not-found' });
    });

    it('increments messagesToClients stat on success', async () => {
      presence.addClient('client-1', 'node-1');
      await router.sendToClient('client-1', { text: 'hello' });
      const stats = router.getStats();
      expect(stats.messagesToClients).toBe(1);
    });

    it('increments deliveryFailures stat on failure', async () => {
      await router.sendToClient('nonexistent', { text: 'hello' });
      const stats = router.getStats();
      expect(stats.deliveryFailures).toBe(1);
    });
  });

  describe('sendToChannel', () => {
    it('delegates to ChannelManager', async () => {
      await router.sendToChannel('room-1', { text: 'hello' });
      const broadcasts = channels.getBroadcasts();
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0].channelId).toBe('room-1');
      expect(broadcasts[0].message).toEqual({ text: 'hello' });
    });

    it('passes excludeClientId parameter', async () => {
      await router.sendToChannel('room-1', { text: 'hello' }, 'client-1');
      const broadcasts = channels.getBroadcasts();
      expect(broadcasts[0].excludeClientId).toBe('client-1');
    });

    it('increments messagesToChannels stat', async () => {
      await router.sendToChannel('room-1', { text: 'hello' });
      const stats = router.getStats();
      expect(stats.messagesToChannels).toBe(1);
    });
  });

  describe('broadcast', () => {
    it('groups clients by node and sends one message per node', async () => {
      presence.addClient('client-1', 'node-1');
      presence.addClient('client-2', 'node-1');
      presence.addClient('client-3', 'node-2');
      await router.broadcast({ text: 'announcement' });
      const sent = transport.getSentMessages();
      expect(sent).toHaveLength(1); // Only to node-2
      expect(sent[0].target.id).toBe('node-2');
    });

    it('emits local-broadcast for local clients', async () => {
      const listener = jest.fn();
      router.on('local-broadcast', listener);
      presence.addClient('client-1', 'node-1');
      presence.addClient('client-2', 'node-1');
      await router.broadcast({ text: 'announcement' });
      expect(listener).toHaveBeenCalledWith({
        clientIds: ['client-1', 'client-2'],
        message: { text: 'announcement' }
      });
    });

    it('applies filter function if provided', async () => {
      presence.addClient('client-1', 'node-1', { role: 'admin' });
      presence.addClient('client-2', 'node-1', { role: 'user' });
      presence.addClient('client-3', 'node-2', { role: 'admin' });
      const listener = jest.fn();
      router.on('local-broadcast', listener);
      await router.broadcast({ text: 'admin-only' }, (entry) => entry.metadata.role === 'admin');
      expect(listener).toHaveBeenCalledWith({
        clientIds: ['client-1'],
        message: { text: 'admin-only' }
      });
      const sent = transport.getSentMessages();
      expect(sent).toHaveLength(1);
      expect(sent[0].msg.data.targetClientIds).toEqual(['client-3']);
    });

    it('increments broadcasts stat', async () => {
      presence.addClient('client-1', 'node-1');
      await router.broadcast({ text: 'announcement' });
      const stats = router.getStats();
      expect(stats.broadcasts).toBe(1);
    });

    it('handles empty client list without error', async () => {
      await expect(router.broadcast({ text: 'no one' })).resolves.not.toThrow();
    });
  });

  describe('publishToTopic', () => {
    it('delegates to PubSubManager', async () => {
      await router.publishToTopic('chat.room1', { message: 'hello' });
      const publishes = pubsub.getPublishes();
      expect(publishes).toHaveLength(1);
      expect(publishes[0].topic).toBe('chat.room1');
      expect(publishes[0].payload).toEqual({ message: 'hello' });
    });

    it('increments topicPublishes stat', async () => {
      await router.publishToTopic('chat.room1', { message: 'hello' });
      const stats = router.getStats();
      expect(stats.topicPublishes).toBe(1);
    });
  });

  describe('getStats', () => {
    it('returns zero stats initially', () => {
      const stats = router.getStats();
      expect(stats).toEqual({
        messagesToClients: 0,
        messagesToChannels: 0,
        broadcasts: 0,
        topicPublishes: 0,
        deliveryFailures: 0
      });
    });

    it('returns copy of stats object', () => {
      const stats1 = router.getStats();
      stats1.messagesToClients = 999;
      const stats2 = router.getStats();
      expect(stats2.messagesToClients).toBe(0);
    });

    it('accumulates stats across multiple operations', async () => {
      presence.addClient('client-1', 'node-1');
      await router.sendToClient('client-1', { text: 'msg1' });
      await router.sendToClient('client-1', { text: 'msg2' });
      await router.sendToChannel('room-1', { text: 'msg3' });
      await router.broadcast({ text: 'msg4' });
      await router.publishToTopic('topic1', { text: 'msg5' });
      await router.sendToClient('nonexistent', { text: 'msg6' });
      const stats = router.getStats();
      expect(stats.messagesToClients).toBe(2);
      expect(stats.messagesToChannels).toBe(1);
      expect(stats.broadcasts).toBe(1);
      expect(stats.topicPublishes).toBe(1);
      expect(stats.deliveryFailures).toBe(1);
    });
  });
});
