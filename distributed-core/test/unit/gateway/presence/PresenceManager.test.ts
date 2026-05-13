import { EventEmitter } from 'events';
import { PresenceManager } from '../../../../src/gateway/presence/PresenceManager';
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
}

describe('PresenceManager', () => {
  let transport: MockTransport;
  let cluster: MockClusterManager;
  let manager: PresenceManager;

  beforeEach(() => {
    jest.useFakeTimers();
    transport = new MockTransport();
    cluster = new MockClusterManager('node-1');
    manager = new PresenceManager('node-1', transport as any, cluster as any);
  });

  afterEach(() => {
    manager.destroy();
    jest.useRealTimers();
  });

  describe('trackClient', () => {
    it('tracks a client with default metadata', () => {
      const entry = manager.trackClient('client-1');
      expect(entry.clientId).toBe('client-1');
      expect(entry.nodeId).toBe('node-1');
      expect(entry.metadata).toEqual({});
      expect(entry.connectedAt).toBeGreaterThan(0);
      expect(entry.lastSeen).toBe(entry.connectedAt);
    });

    it('tracks a client with custom metadata', () => {
      const entry = manager.trackClient('client-1', { status: 'active', role: 'admin' });
      expect(entry.metadata).toEqual({ status: 'active', role: 'admin' });
    });

    it('emits client-tracked event', () => {
      const listener = jest.fn();
      manager.on('client-tracked', listener);
      const entry = manager.trackClient('client-1');
      expect(listener).toHaveBeenCalledWith(entry);
    });

    it('includes tracked client in local clients list', () => {
      manager.trackClient('client-1');
      const localClients = manager.getLocalClients();
      expect(localClients).toHaveLength(1);
      expect(localClients[0].clientId).toBe('client-1');
    });
  });

  describe('untrackClient', () => {
    it('untracks an existing client', () => {
      manager.trackClient('client-1');
      const result = manager.untrackClient('client-1');
      expect(result).toBe(true);
      const localClients = manager.getLocalClients();
      expect(localClients).toHaveLength(0);
    });

    it('returns false if client does not exist', () => {
      const result = manager.untrackClient('nonexistent');
      expect(result).toBe(false);
    });

    it('emits client-untracked event', () => {
      const listener = jest.fn();
      manager.trackClient('client-1');
      manager.on('client-untracked', listener);
      manager.untrackClient('client-1');
      expect(listener).toHaveBeenCalled();
      expect(listener.mock.calls[0][0].clientId).toBe('client-1');
    });
  });

  describe('updateClient', () => {
    it('updates metadata for an existing client', () => {
      manager.trackClient('client-1', { status: 'away' });
      const updated = manager.updateClient('client-1', { status: 'active', newField: 'value' });
      expect(updated).toBeDefined();
      expect(updated!.metadata).toEqual({ status: 'active', newField: 'value' });
    });

    it('updates lastSeen timestamp', () => {
      const startTime = Date.now();
      jest.setSystemTime(startTime);
      manager.trackClient('client-1');
      const originalLastSeen = startTime;
      jest.setSystemTime(startTime + 1000);
      manager.updateClient('client-1', { updated: true });
      const updated = manager.getClient('client-1')!;
      expect(updated.lastSeen).toBe(startTime + 1000);
      expect(updated.lastSeen).toBeGreaterThan(originalLastSeen);
    });

    it('returns undefined if client does not exist', () => {
      const result = manager.updateClient('nonexistent', { foo: 'bar' });
      expect(result).toBeUndefined();
    });

    it('emits client-updated event', () => {
      const listener = jest.fn();
      manager.trackClient('client-1');
      manager.on('client-updated', listener);
      manager.updateClient('client-1', { new: 'meta' });
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('heartbeat', () => {
    it('updates lastSeen for an existing client', () => {
      const startTime = Date.now();
      jest.setSystemTime(startTime);
      manager.trackClient('client-1');
      const originalLastSeen = startTime;
      jest.setSystemTime(startTime + 1000);
      manager.heartbeat('client-1');
      const updated = manager.getClient('client-1')!;
      expect(updated.lastSeen).toBe(startTime + 1000);
      expect(updated.lastSeen).toBeGreaterThan(originalLastSeen);
    });

    it('is a no-op for nonexistent client', () => {
      expect(() => manager.heartbeat('nonexistent')).not.toThrow();
    });
  });

  describe('getClient', () => {
    it('returns local client entry', () => {
      manager.trackClient('client-1');
      const entry = manager.getClient('client-1');
      expect(entry).toBeDefined();
      expect(entry!.clientId).toBe('client-1');
    });

    it('returns remote client entry', () => {
      // Simulate remote sync message
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const entry = manager.getClient('remote-1');
      expect(entry).toBeDefined();
      expect(entry!.clientId).toBe('remote-1');
      expect(entry!.nodeId).toBe('node-2');
    });

    it('returns undefined if client does not exist', () => {
      expect(manager.getClient('nonexistent')).toBeUndefined();
    });
  });

  describe('getClientNode', () => {
    it('returns nodeId for local client', () => {
      manager.trackClient('client-1');
      expect(manager.getClientNode('client-1')).toBe('node-1');
    });

    it('returns undefined for nonexistent client', () => {
      expect(manager.getClientNode('nonexistent')).toBeUndefined();
    });
  });

  describe('getLocalClients', () => {
    it('returns empty array when no local clients', () => {
      expect(manager.getLocalClients()).toEqual([]);
    });

    it('returns all local clients', () => {
      manager.trackClient('client-1');
      manager.trackClient('client-2');
      const clients = manager.getLocalClients();
      expect(clients).toHaveLength(2);
      expect(clients.map(c => c.clientId)).toContain('client-1');
      expect(clients.map(c => c.clientId)).toContain('client-2');
    });
  });

  describe('getRemoteClients', () => {
    it('returns empty array when no remote clients', () => {
      expect(manager.getRemoteClients()).toEqual([]);
    });

    it('returns all remote clients after sync', () => {
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [
            { clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() },
            { clientId: 'remote-2', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }
          ]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const clients = manager.getRemoteClients();
      expect(clients).toHaveLength(2);
    });
  });

  describe('getOnlineClients', () => {
    it('combines local and remote clients', () => {
      manager.trackClient('local-1');
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const online = manager.getOnlineClients();
      expect(online).toHaveLength(2);
      expect(online.map(c => c.clientId)).toContain('local-1');
      expect(online.map(c => c.clientId)).toContain('remote-1');
    });
  });

  describe('getClientsByNode', () => {
    it('filters clients by node ID', () => {
      manager.trackClient('local-1');
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const node1Clients = manager.getClientsByNode('node-1');
      expect(node1Clients).toHaveLength(1);
      expect(node1Clients[0].clientId).toBe('local-1');
      const node2Clients = manager.getClientsByNode('node-2');
      expect(node2Clients).toHaveLength(1);
      expect(node2Clients[0].clientId).toBe('remote-1');
    });
  });

  describe('getStats', () => {
    it('returns zero stats for empty manager', () => {
      const stats = manager.getStats();
      expect(stats).toEqual({
        localClients: 0,
        remoteClients: 0,
        totalClients: 0,
        nodeCount: 0,
        lastSyncTimestamp: 0
      });
    });

    it('computes stats correctly with local and remote clients', () => {
      manager.trackClient('local-1');
      manager.trackClient('local-2');
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [
            { clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() },
            { clientId: 'remote-2', nodeId: 'node-3', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }
          ]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const stats = manager.getStats();
      expect(stats.localClients).toBe(2);
      expect(stats.remoteClients).toBe(2);
      expect(stats.totalClients).toBe(4);
      expect(stats.nodeCount).toBe(3); // node-1, node-2, node-3
    });
  });

  describe('expireStaleClients', () => {
    it('removes remote clients that exceed TTL', async () => {
      const now = Date.now();
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: now, lastSeen: now }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: now
      };
      transport.simulateMessage(msg);
      expect(manager.getRemoteClients()).toHaveLength(1);
      // Advance past TTL (default 300000ms = 5 min) + TTL timer (30s intervals)
      await jest.advanceTimersByTimeAsync(330000);
      expect(manager.getRemoteClients()).toHaveLength(0);
    });

    it('emits client-expired event', async () => {
      const listener = jest.fn();
      manager.on('client-expired', listener);
      const now = Date.now();
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: now, lastSeen: now }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: now
      };
      transport.simulateMessage(msg);
      await jest.advanceTimersByTimeAsync(330000);
      expect(listener).toHaveBeenCalled();
      expect(listener.mock.calls[0][0].clientId).toBe('remote-1');
    });

    it('does not expire clients within TTL', async () => {
      const now = Date.now();
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: now, lastSeen: now }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: now
      };
      transport.simulateMessage(msg);
      await jest.advanceTimersByTimeAsync(60000); // 1 min, under 5 min TTL
      expect(manager.getRemoteClients()).toHaveLength(1);
    });
  });

  describe('handleRemoteMessage - track action', () => {
    it('adds remote client on track message', () => {
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'track',
          entry: { clientId: 'remote-1', nodeId: 'node-2', metadata: { role: 'viewer' }, connectedAt: Date.now(), lastSeen: Date.now() }
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      const client = manager.getClient('remote-1');
      expect(client).toBeDefined();
      expect(client!.nodeId).toBe('node-2');
      expect(client!.metadata.role).toBe('viewer');
    });
  });

  describe('handleRemoteMessage - untrack action', () => {
    it('removes remote client on untrack message', () => {
      // First track
      const trackMsg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'track',
          entry: { clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(trackMsg);
      expect(manager.getClient('remote-1')).toBeDefined();
      // Then untrack
      const untrackMsg: Message = {
        id: 'msg-2',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'untrack',
          clientId: 'remote-1'
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(untrackMsg);
      expect(manager.getClient('remote-1')).toBeUndefined();
    });
  });

  describe('handleRemoteMessage - sync action', () => {
    it('replaces all remote clients from sender node with synced entries', () => {
      // Initial sync with 2 clients
      const msg1: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [
            { clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() },
            { clientId: 'remote-2', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }
          ]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg1);
      expect(manager.getRemoteClients()).toHaveLength(2);
      // Second sync with only 1 client (should replace previous 2)
      const msg2: Message = {
        id: 'msg-2',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-3', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg2);
      const remoteClients = manager.getRemoteClients();
      expect(remoteClients).toHaveLength(1);
      expect(remoteClients[0].clientId).toBe('remote-3');
    });

    it('emits sync-received event', () => {
      const listener = jest.fn();
      manager.on('sync-received', listener);
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [{ clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      expect(listener).toHaveBeenCalledWith({ nodeId: 'node-2', count: 1 });
    });
  });

  describe('periodic sync', () => {
    it('broadcasts presence on sync interval', async () => {
      const listener = jest.fn();
      manager.on('sync-sent', listener);
      manager.trackClient('client-1');
      // Default syncInterval is 5000ms
      await jest.advanceTimersByTimeAsync(5001);
      expect(listener).toHaveBeenCalled();
    });

    it('updates lastSyncTimestamp', async () => {
      manager.trackClient('client-1');
      const statsBefore = manager.getStats();
      expect(statsBefore.lastSyncTimestamp).toBe(0);
      await jest.advanceTimersByTimeAsync(5001);
      const statsAfter = manager.getStats();
      expect(statsAfter.lastSyncTimestamp).toBeGreaterThan(0);
    });
  });

  describe('member-left handling', () => {
    it('removes all remote clients from departed node', () => {
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'sync',
          entries: [
            { clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() },
            { clientId: 'remote-2', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }
          ]
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      expect(manager.getRemoteClients()).toHaveLength(2);
      // Simulate node-2 leaving
      cluster.emit('member-left', 'node-2');
      expect(manager.getRemoteClients()).toHaveLength(0);
    });
  });

  describe('destroy', () => {
    it('clears all timers', () => {
      manager.destroy();
      const stats = manager.getStats();
      expect(stats.totalClients).toBe(0);
    });

    it('removes transport message listener', () => {
      manager.destroy();
      // Subsequent messages should not be handled
      const msg: Message = {
        id: 'msg-1',
        type: MessageType.CUSTOM,
        data: {
          subsystem: 'presence',
          action: 'track',
          entry: { clientId: 'remote-1', nodeId: 'node-2', metadata: {}, connectedAt: Date.now(), lastSeen: Date.now() }
        },
        sender: { id: 'node-2', address: '127.0.0.1', port: 9001 },
        timestamp: Date.now()
      };
      transport.simulateMessage(msg);
      expect(manager.getClient('remote-1')).toBeUndefined();
    });

    it('clears all clients', () => {
      manager.trackClient('local-1');
      manager.destroy();
      expect(manager.getLocalClients()).toHaveLength(0);
    });
  });
});
