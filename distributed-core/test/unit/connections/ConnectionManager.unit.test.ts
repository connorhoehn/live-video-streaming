/**
 * Unit tests for `ConnectionManager`.
 *
 * Uses real `Connection` and `Session` instances (no-op sendFn, heartbeat
 * disabled via config) to exercise the manager's tag indexing and
 * broadcast routing logic without any network I/O.
 *
 * Covers:
 *   - createConnection: stores connection, throws on duplicate id, emits event
 *   - removeConnection: removes from index, closes connection, returns false for unknown
 *   - getConnection / getAllConnections / getActiveConnections
 *   - getConnectionsByTag: tag index lookup, returns only active connections
 *   - getAllConnectionsWithTag
 *   - broadcast: sends to all active, returns count, skips inactive
 *   - broadcastByTag: targets by tag, respects excludeConnectionId
 *   - broadcastByTags: multi-tag AND filter
 *   - getStats: totalConnections, activeConnections, uniqueUsers
 *   - cleanup: removes idle connections
 *   - closeAll: closes everything and clears state
 */

import { ConnectionManager } from '../../../src/connections/ConnectionManager';

// Use a long heartbeat interval so the timer never fires during tests.
// The timer is unref'd by Connection, so it won't block Jest from exiting.
const NO_HEARTBEAT: Record<string, unknown> = { heartbeatInterval: 86_400_000, timeoutMs: 0 };

function noop(): void { /* no-op send function */ }

// ─── Helpers ──────────────────────────────────────────────────────────────────

function addConnection(
  mgr: ConnectionManager,
  id: string,
  metadata: Record<string, any> = {},
): ReturnType<ConnectionManager['createConnection']> {
  return mgr.createConnection(id, noop, metadata, NO_HEARTBEAT as any);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ConnectionManager', () => {
  let mgr: ConnectionManager;

  beforeEach(() => {
    mgr = new ConnectionManager(NO_HEARTBEAT as any);
  });

  afterEach(() => {
    mgr.closeAll();
  });

  // ─── createConnection ───────────────────────────────────────────────────────

  describe('createConnection', () => {
    it('stores the connection and returns it', () => {
      const conn = addConnection(mgr, 'c1');
      expect(conn.id).toBe('c1');
      expect(mgr.getConnection('c1')).toBe(conn);
    });

    it('throws when a connection with the same id already exists', () => {
      addConnection(mgr, 'dup');
      expect(() => addConnection(mgr, 'dup')).toThrow('already exists');
    });

    it('emits connection-created', () => {
      const spy = jest.fn();
      mgr.on('connection-created', spy);
      addConnection(mgr, 'c2');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].id).toBe('c2');
    });
  });

  // ─── removeConnection ──────────────────────────────────────────────────────

  describe('removeConnection', () => {
    it('returns true and removes the connection', () => {
      addConnection(mgr, 'c3');
      expect(mgr.removeConnection('c3')).toBe(true);
      expect(mgr.getConnection('c3')).toBeUndefined();
    });

    it('returns false for an unknown id', () => {
      expect(mgr.removeConnection('unknown')).toBe(false);
    });

    it('emits connection-removed', () => {
      addConnection(mgr, 'c4');
      const spy = jest.fn();
      mgr.on('connection-removed', spy);
      mgr.removeConnection('c4');
      expect(spy).toHaveBeenCalledWith('c4');
    });
  });

  // ─── getConnection / getAllConnections / getActiveConnections ───────────────

  describe('getConnection / getAllConnections / getActiveConnections', () => {
    it('getConnection returns undefined for unknown id', () => {
      expect(mgr.getConnection('nope')).toBeUndefined();
    });

    it('getAllConnections returns all stored connections', () => {
      addConnection(mgr, 'a');
      addConnection(mgr, 'b');
      expect(mgr.getAllConnections()).toHaveLength(2);
    });

    it('getActiveConnections excludes closed connections', () => {
      addConnection(mgr, 'active1');
      const closing = addConnection(mgr, 'closing1');
      closing.close('test');
      // closed connection may still be in the map before 'closed' event triggers removal
      const active = mgr.getActiveConnections();
      expect(active.every(c => c.isActive())).toBe(true);
    });
  });

  // ─── tag indexing ──────────────────────────────────────────────────────────

  describe('getConnectionsByTag', () => {
    it('returns connections matching a tag', () => {
      addConnection(mgr, 'u1', { userId: 'alice' });
      addConnection(mgr, 'u2', { userId: 'alice' });
      addConnection(mgr, 'u3', { userId: 'bob' });
      expect(mgr.getConnectionsByTag('userId', 'alice')).toHaveLength(2);
    });

    it('returns empty array when no connections match', () => {
      addConnection(mgr, 'u4', { userId: 'alice' });
      expect(mgr.getConnectionsByTag('userId', 'charlie')).toEqual([]);
    });

    it('returns empty array when tag key has never been registered', () => {
      expect(mgr.getConnectionsByTag('unknown-key', 'x')).toEqual([]);
    });
  });

  describe('getAllConnectionsWithTag', () => {
    it('returns all connections with any value for the tag key', () => {
      addConnection(mgr, 'x1', { userId: 'alice' });
      addConnection(mgr, 'x2', { userId: 'bob' });
      addConnection(mgr, 'x3', {}); // no userId
      expect(mgr.getAllConnectionsWithTag('userId')).toHaveLength(2);
    });

    it('returns empty array for unknown tag key', () => {
      expect(mgr.getAllConnectionsWithTag('nope')).toEqual([]);
    });
  });

  // ─── broadcast ─────────────────────────────────────────────────────────────

  describe('broadcast', () => {
    it('sends to all active connections and returns the count', () => {
      const sends: string[] = [];
      mgr.createConnection('b1', (m) => sends.push(m as string), {}, NO_HEARTBEAT as any);
      mgr.createConnection('b2', (m) => sends.push(m as string), {}, NO_HEARTBEAT as any);
      const count = mgr.broadcast({ type: 'ping' });
      expect(count).toBe(2);
      expect(sends).toHaveLength(2);
    });

    it('applies a filter function', () => {
      const sends: string[] = [];
      mgr.createConnection('f1', (m) => sends.push(m as string), { userId: 'a' }, NO_HEARTBEAT as any);
      mgr.createConnection('f2', (m) => sends.push(m as string), { userId: 'b' }, NO_HEARTBEAT as any);
      const count = mgr.broadcast({ type: 'ping' }, (conn) => conn.session.get('userId') === 'a');
      expect(count).toBe(1);
    });

    it('skips inactive connections', () => {
      const sends: string[] = [];
      const c1 = mgr.createConnection('dead1', (m) => sends.push(m as string), {}, NO_HEARTBEAT as any);
      c1.close('bye');
      const count = mgr.broadcast({ type: 'ping' });
      expect(count).toBe(0);
    });
  });

  // ─── broadcastByTag ────────────────────────────────────────────────────────

  describe('broadcastByTag', () => {
    it('sends only to matching tagged connections', () => {
      const alice1Sends: string[] = [];
      const alice2Sends: string[] = [];
      const bobSends: string[] = [];
      mgr.createConnection('a1', (m) => alice1Sends.push(m as string), { userId: 'alice' }, NO_HEARTBEAT as any);
      mgr.createConnection('a2', (m) => alice2Sends.push(m as string), { userId: 'alice' }, NO_HEARTBEAT as any);
      mgr.createConnection('b1', (m) => bobSends.push(m as string), { userId: 'bob' }, NO_HEARTBEAT as any);

      const count = mgr.broadcastByTag('userId', 'alice', { msg: 'hi' });
      expect(count).toBe(2);
      expect(alice1Sends).toHaveLength(1);
      expect(alice2Sends).toHaveLength(1);
      expect(bobSends).toHaveLength(0);
    });

    it('excludes the specified connection id', () => {
      const sends: string[] = [];
      mgr.createConnection('excl1', (m) => sends.push(m as string), { userId: 'alice' }, NO_HEARTBEAT as any);
      mgr.createConnection('excl2', () => {}, { userId: 'alice' }, NO_HEARTBEAT as any);

      const count = mgr.broadcastByTag('userId', 'alice', { msg: 'hi' }, 'excl2');
      expect(count).toBe(1);
      expect(sends).toHaveLength(1);
    });
  });

  // ─── broadcastByTags ──────────────────────────────────────────────────────

  describe('broadcastByTags', () => {
    it('requires ALL specified tags to match', () => {
      const sends: string[] = [];
      // This connection has both userId and roomId
      mgr.createConnection('bt1', (m) => sends.push(m as string), { userId: 'alice', roomId: 'room1' }, NO_HEARTBEAT as any);
      // This connection only has userId
      mgr.createConnection('bt2', () => {}, { userId: 'alice' }, NO_HEARTBEAT as any);

      const count = mgr.broadcastByTags({ userId: 'alice', room: 'room1' }, { msg: 'hello' });
      expect(count).toBe(1);
      expect(sends).toHaveLength(1);
    });
  });

  // ─── getStats ─────────────────────────────────────────────────────────────

  describe('getStats', () => {
    it('reports correct counts', () => {
      addConnection(mgr, 'st1', { userId: 'alice' });
      addConnection(mgr, 'st2', { userId: 'alice' });
      addConnection(mgr, 'st3', { userId: 'bob' });
      const stats = mgr.getStats();
      expect(stats.totalConnections).toBe(3);
      expect(stats.activeConnections).toBe(3);
      expect(stats.uniqueUsers).toBe(2);
    });

    it('counts a closed connection as inactive', () => {
      const conn = addConnection(mgr, 'closed1');
      conn.close('done');
      const stats = mgr.getStats();
      // Connection is still in map until removed; but activeConnections excludes closed
      expect(stats.activeConnections).toBe(0);
    });
  });

  // ─── cleanup ──────────────────────────────────────────────────────────────

  describe('cleanup', () => {
    it('removes connections idle longer than maxIdleTime', async () => {
      addConnection(mgr, 'idle1');
      // Wait 2ms then use maxIdleTime=1 to trigger cleanup
      await new Promise(r => setTimeout(r, 2));
      const removed = mgr.cleanup(1);
      expect(removed).toBeGreaterThanOrEqual(1);
      expect(mgr.getConnection('idle1')).toBeUndefined();
    });

    it('keeps connections that have not been idle long enough', () => {
      addConnection(mgr, 'fresh1');
      const removed = mgr.cleanup(60_000);
      expect(removed).toBe(0);
      expect(mgr.getConnection('fresh1')).toBeDefined();
    });
  });

  // ─── closeAll ─────────────────────────────────────────────────────────────

  describe('closeAll', () => {
    it('closes all connections and empties the registry', () => {
      addConnection(mgr, 'ca1');
      addConnection(mgr, 'ca2');
      mgr.closeAll();
      expect(mgr.getAllConnections()).toHaveLength(0);
    });
  });
});
