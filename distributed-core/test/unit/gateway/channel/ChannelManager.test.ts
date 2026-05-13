import { EventEmitter } from 'events';
import { ChannelManager } from '../../../../src/gateway/channel/ChannelManager';
import { Transport } from '../../../../src/transport/Transport';
import { ClusterManager } from '../../../../src/cluster/ClusterManager';
import { Message, MessageType } from '../../../../src/types';

// Mock Transport
class MockTransport extends EventEmitter {
  private messageListeners: Array<(msg: Message) => void> = [];

  onMessage(listener: (msg: Message) => void): void {
    this.messageListeners.push(listener);
  }

  removeMessageListener(listener: (msg: Message) => void): void {
    const idx = this.messageListeners.indexOf(listener);
    if (idx >= 0) this.messageListeners.splice(idx, 1);
  }

  async send(_msg: Message, _target: any): Promise<void> {
    // no-op for unit tests
  }

  getLocalNodeInfo(): any {
    return { id: 'node-1', address: '127.0.0.1', port: 9000 };
  }

  // Simulate receiving a message
  simulateMessage(msg: Message): void {
    this.messageListeners.forEach(listener => listener(msg));
  }
}

// Mock ClusterManager
class MockClusterManager extends EventEmitter {
  constructor(private localNodeId: string) {
    super();
  }

  getMembership(): Map<string, any> {
    return new Map([
      [this.localNodeId, { status: 'ALIVE', metadata: { address: '127.0.0.1', port: 9000 } }],
      ['node-2', { status: 'ALIVE', metadata: { address: '127.0.0.1', port: 9001 } }]
    ]);
  }

  hashRing = {
    getNode: (key: string): string => {
      // Deterministic assignment: channels starting with 'a' → node-1, else → node-2
      return key.startsWith('a') ? 'node-1' : 'node-2';
    }
  };
}

describe('ChannelManager', () => {
  let transport: MockTransport;
  let cluster: MockClusterManager;
  let manager: ChannelManager;

  beforeEach(() => {
    jest.useFakeTimers();
    transport = new MockTransport();
    cluster = new MockClusterManager('node-1');
    manager = new ChannelManager('node-1', transport as any, cluster as any);
  });

  afterEach(() => {
    manager.destroy();
    jest.useRealTimers();
  });

  describe('createChannel', () => {
    it('creates a channel with default config', () => {
      const info = manager.createChannel('test-channel');
      expect(info.id).toBe('test-channel');
      expect(info.members.size).toBe(0);
      expect(info.config.maxMembers).toBe(10000);
      expect(info.config.persistent).toBe(false);
    });

    it('creates a channel with custom config', () => {
      const info = manager.createChannel('test-channel', {
        maxMembers: 50,
        metadata: { category: 'gaming' },
        persistent: true
      });
      expect(info.config.maxMembers).toBe(50);
      expect(info.config.metadata).toEqual({ category: 'gaming' });
      expect(info.config.persistent).toBe(true);
    });

    it('assigns ownership based on hash ring', () => {
      const infoA = manager.createChannel('alice-room');
      const infoB = manager.createChannel('bob-room');
      expect(infoA.ownerNodeId).toBe('node-1'); // starts with 'a'
      expect(infoB.ownerNodeId).toBe('node-2'); // starts with 'b'
    });

    it('emits channel-created event', () => {
      const listener = jest.fn();
      manager.on('channel-created', listener);
      const info = manager.createChannel('test-channel');
      expect(listener).toHaveBeenCalledWith(info);
    });
  });

  describe('joinChannel', () => {
    it('allows a client to join a channel', () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      const members = manager.getMembers('test-channel');
      expect(members).toEqual(['client-1']);
    });

    it('auto-creates channel if it does not exist', () => {
      manager.joinChannel('new-channel', 'client-1');
      const channel = manager.getChannel('new-channel');
      expect(channel).toBeDefined();
      expect(channel!.members.has('client-1')).toBe(true);
    });

    it('allows multiple clients to join', () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      manager.joinChannel('test-channel', 'client-2');
      const members = manager.getMembers('test-channel');
      expect(members).toHaveLength(2);
      expect(members).toContain('client-1');
      expect(members).toContain('client-2');
    });

    it('throws error when channel is full', () => {
      manager.createChannel('test-channel', { maxMembers: 2 });
      manager.joinChannel('test-channel', 'client-1');
      manager.joinChannel('test-channel', 'client-2');
      expect(() => manager.joinChannel('test-channel', 'client-3')).toThrow(/full/);
    });

    it('emits member:joined event with new name', () => {
      const listener = jest.fn();
      manager.on('member:joined', listener);
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      expect(listener).toHaveBeenCalledWith({ channelId: 'test-channel', clientId: 'client-1' });
    });

    it('emits legacy member-joined event during deprecation window', () => {
      const listener = jest.fn();
      manager.on('member-joined', listener);
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      expect(listener).toHaveBeenCalledWith({ channelId: 'test-channel', clientId: 'client-1' });
    });
  });

  describe('leaveChannel', () => {
    it('removes a client from a channel', () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      manager.leaveChannel('test-channel', 'client-1');
      const members = manager.getMembers('test-channel');
      expect(members).toHaveLength(0);
    });

    it('is a no-op if channel does not exist', () => {
      expect(() => manager.leaveChannel('nonexistent', 'client-1')).not.toThrow();
    });

    it('emits member:left event with new name', () => {
      const listener = jest.fn();
      manager.on('member:left', listener);
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      manager.leaveChannel('test-channel', 'client-1');
      expect(listener).toHaveBeenCalledWith({ channelId: 'test-channel', clientId: 'client-1' });
    });

    it('emits legacy member-left event during deprecation window', () => {
      const listener = jest.fn();
      manager.on('member-left', listener);
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      manager.leaveChannel('test-channel', 'client-1');
      expect(listener).toHaveBeenCalledWith({ channelId: 'test-channel', clientId: 'client-1' });
    });
  });

  describe('getChannel', () => {
    it('returns channel info if it exists', () => {
      const created = manager.createChannel('test-channel');
      const retrieved = manager.getChannel('test-channel');
      expect(retrieved).toEqual(created);
    });

    it('returns undefined if channel does not exist', () => {
      expect(manager.getChannel('nonexistent')).toBeUndefined();
    });
  });

  describe('getMembers', () => {
    it('returns empty array for nonexistent channel', () => {
      expect(manager.getMembers('nonexistent')).toEqual([]);
    });

    it('returns array of member IDs', () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      manager.joinChannel('test-channel', 'client-2');
      const members = manager.getMembers('test-channel');
      expect(members).toHaveLength(2);
      expect(members).toContain('client-1');
      expect(members).toContain('client-2');
    });
  });

  describe('getChannelOwner', () => {
    it('returns owner node ID from hash ring', () => {
      expect(manager.getChannelOwner('alice-room')).toBe('node-1');
      expect(manager.getChannelOwner('bob-room')).toBe('node-2');
    });
  });

  describe('isOwner', () => {
    it('returns true if local node owns the channel', () => {
      expect(manager.isOwner('alice-room')).toBe(true);
    });

    it('returns false if local node does not own the channel', () => {
      expect(manager.isOwner('bob-room')).toBe(false);
    });
  });

  describe('destroyChannel', () => {
    it('removes the channel', () => {
      manager.createChannel('test-channel');
      manager.destroyChannel('test-channel');
      expect(manager.getChannel('test-channel')).toBeUndefined();
    });

    it('is a no-op if channel does not exist', () => {
      expect(() => manager.destroyChannel('nonexistent')).not.toThrow();
    });

    it('emits channel-destroyed event', () => {
      const listener = jest.fn();
      manager.on('channel-destroyed', listener);
      manager.createChannel('test-channel');
      manager.destroyChannel('test-channel');
      expect(listener).toHaveBeenCalledWith({ channelId: 'test-channel' });
    });
  });

  describe('getOwnedChannels', () => {
    it('returns only channels owned by local node', () => {
      manager.createChannel('alice-room'); // owned by node-1
      manager.createChannel('bob-room');   // owned by node-2
      const owned = manager.getOwnedChannels();
      expect(owned).toHaveLength(1);
      expect(owned[0].id).toBe('alice-room');
    });

    it('returns empty array if no channels are owned', () => {
      manager.createChannel('bob-room'); // owned by node-2
      const owned = manager.getOwnedChannels();
      expect(owned).toHaveLength(0);
    });
  });

  describe('getStats', () => {
    it('returns zero stats for empty manager', () => {
      const stats = manager.getStats();
      expect(stats).toEqual({
        totalChannels: 0,
        ownedChannels: 0,
        totalMembers: 0,
        averageMembersPerChannel: 0
      });
    });

    it('computes stats correctly with channels and members', () => {
      manager.createChannel('alice-room'); // owned by node-1
      manager.joinChannel('alice-room', 'client-1');
      manager.joinChannel('alice-room', 'client-2');
      manager.createChannel('bob-room');   // owned by node-2
      manager.joinChannel('bob-room', 'client-3');
      const stats = manager.getStats();
      expect(stats.totalChannels).toBe(2);
      expect(stats.ownedChannels).toBe(1); // only alice-room owned by node-1
      expect(stats.totalMembers).toBe(3);
      expect(stats.averageMembersPerChannel).toBe(1.5);
    });
  });

  describe('cleanupEmptyChannels', () => {
    it('removes empty non-persistent channels after cleanup interval', async () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      manager.leaveChannel('test-channel', 'client-1');
      // Channel lastActivity is now at time T. Need to wait 60s + trigger cleanup timer.
      // Timer fires every 60s. Advance 120s to ensure cleanup runs and enough time has passed.
      await jest.advanceTimersByTimeAsync(120001);
      expect(manager.getChannel('test-channel')).toBeUndefined();
    });

    it('does not remove persistent channels even if empty', async () => {
      manager.createChannel('test-channel', { persistent: true });
      await jest.advanceTimersByTimeAsync(120000);
      expect(manager.getChannel('test-channel')).toBeDefined();
    });

    it('does not remove channels with members', async () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      await jest.advanceTimersByTimeAsync(120000);
      expect(manager.getChannel('test-channel')).toBeDefined();
    });

    it('emits channel-destroyed on cleanup', async () => {
      const listener = jest.fn();
      manager.on('channel-destroyed', listener);
      manager.createChannel('test-channel');
      // Channel created at T, empty. Advance 120s so cleanup runs and condition met.
      await jest.advanceTimersByTimeAsync(120001);
      expect(listener).toHaveBeenCalledWith({ channelId: 'test-channel' });
    });
  });

  describe('handleRemoteMessage', () => {
    it('handles remote create action', () => {
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'channel',
          action: 'create',
          channelId: 'remote-channel',
          config: { maxMembers: 100 }
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const channel = manager.getChannel('remote-channel');
      expect(channel).toBeDefined();
      expect(channel!.config.maxMembers).toBe(100);
    });

    it('handles remote join action', () => {
      manager.createChannel('test-channel');
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'channel',
          action: 'join',
          channelId: 'test-channel',
          clientId: 'client-remote'
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const members = manager.getMembers('test-channel');
      expect(members).toContain('client-remote');
    });

    it('handles remote leave action', () => {
      manager.createChannel('test-channel');
      manager.joinChannel('test-channel', 'client-1');
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'channel',
          action: 'leave',
          channelId: 'test-channel',
          clientId: 'client-1'
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const members = manager.getMembers('test-channel');
      expect(members).toHaveLength(0);
    });

    it('handles remote destroy action', () => {
      manager.createChannel('test-channel');
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'channel',
          action: 'destroy',
          channelId: 'test-channel'
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      expect(manager.getChannel('test-channel')).toBeUndefined();
    });

    it('handles remote sync action with channel state', () => {
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'channel',
          action: 'sync',
          channelId: 'synced-channel',
          channelState: {
            members: ['client-1', 'client-2'],
            config: { maxMembers: 50, persistent: true },
            createdAt: 1000
          }
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const channel = manager.getChannel('synced-channel');
      expect(channel).toBeDefined();
      expect(channel!.members.size).toBe(2);
      expect(channel!.config.maxMembers).toBe(50);
    });
  });

  describe('destroy', () => {
    it('clears cleanup timer', () => {
      manager.destroy();
      expect(manager.getStats().totalChannels).toBe(0);
    });

    it('removes transport message listener', () => {
      manager.destroy();
      // Subsequent message should not trigger handler
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: { subsystem: 'channel', action: 'create', channelId: 'test' },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      expect(manager.getChannel('test')).toBeUndefined();
    });

    it('clears all channels', () => {
      manager.createChannel('test-channel');
      manager.destroy();
      expect(manager.getStats().totalChannels).toBe(0);
    });
  });
});
