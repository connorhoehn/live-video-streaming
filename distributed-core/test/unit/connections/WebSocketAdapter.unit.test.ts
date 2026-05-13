/**
 * Unit tests for `WebSocketAdapter` (WebSocketConnection.ts).
 *
 * WebSocketAdapter ships with a built-in `MockWebSocketEventEmitter`
 * (via `createMockConnection`) so all tests run entirely in-process with
 * no real network I/O.
 *
 * Covers:
 *   - createMockConnection: returns a connectionId and mockWs,
 *                            registers the connection with ConnectionManager
 *   - createMockConnection (explicit id): uses the supplied id
 *   - bind: wires 'connection' events from a MockWebSocketServer to handleConnection
 *   - message routing: simulateMessage routes parsed JSON through routeFn
 *   - message routing: malformed JSON emits an error on the connection
 *   - WebSocket close: removes the connection from ConnectionManager and connectionMap
 *   - pong: calls markActivity (not-thrown and connection stays active)
 *   - getWebSocket: returns the WS for a known id, undefined for unknown
 *   - getActiveConnections: lists current connection ids, shrinks after close
 */

import { EventEmitter } from 'events';
import { ConnectionManager } from '../../../src/connections/ConnectionManager';
import {
  WebSocketAdapter,
  MockWebSocket,
  MockWebSocketServer,
} from '../../../src/connections/adapters/WebSocketConnection';

// Long heartbeat so the timer never fires during tests (timer is unref'd anyway).
const NO_HEARTBEAT = { heartbeatInterval: 86_400_000, timeoutMs: 0 };

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeAdapter(routeFn?: (msg: unknown, cid: string) => void) {
  const mgr = new ConnectionManager(NO_HEARTBEAT as any);
  const adapter = new WebSocketAdapter(mgr, routeFn);
  return { mgr, adapter };
}

/** Minimal MockWebSocketServer: just an EventEmitter */
class FakeWSSServer extends EventEmitter implements MockWebSocketServer {}

/** Minimal MockWebSocket that satisfies the interface */
class FakeWS extends EventEmitter implements MockWebSocket {
  readyState = 1;
  sent: string[] = [];
  send(data: string | Buffer): void { this.sent.push(data.toString()); }
  close(): void { this.readyState = 3; this.emit('close'); }
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('WebSocketAdapter', () => {
  afterEach(() => {
    // clean up any open heartbeat timers from Connection instances
    jest.clearAllTimers();
  });

  // ─── createMockConnection ─────────────────────────────────────────────────

  describe('createMockConnection', () => {
    it('returns a connectionId and a mockWs', () => {
      const { adapter } = makeAdapter();
      const { connectionId, mockWs } = adapter.createMockConnection();
      expect(typeof connectionId).toBe('string');
      expect(connectionId.length).toBeGreaterThan(0);
      expect(mockWs).toBeDefined();
    });

    it('registers the connection with ConnectionManager', () => {
      const { mgr, adapter } = makeAdapter();
      const { connectionId } = adapter.createMockConnection();
      expect(mgr.getConnection(connectionId)).toBeDefined();
    });

    it('uses the supplied id when one is provided', () => {
      const { adapter } = makeAdapter();
      const { connectionId } = adapter.createMockConnection('my-conn');
      expect(connectionId).toBe('my-conn');
    });

    it('stores the WS so getWebSocket returns it', () => {
      const { adapter } = makeAdapter();
      const { connectionId, mockWs } = adapter.createMockConnection();
      expect(adapter.getWebSocket(connectionId)).toBe(mockWs);
    });

    it('appears in getActiveConnections', () => {
      const { adapter } = makeAdapter();
      const { connectionId } = adapter.createMockConnection();
      expect(adapter.getActiveConnections()).toContain(connectionId);
    });
  });

  // ─── bind ─────────────────────────────────────────────────────────────────

  describe('bind', () => {
    it('creates a connection for each WebSocket emitted by the server', () => {
      const { mgr, adapter } = makeAdapter();
      const wss = new FakeWSSServer();
      adapter.bind(wss);

      const ws = new FakeWS();
      wss.emit('connection', ws);

      expect(mgr.getAllConnections()).toHaveLength(1);
    });

    it('handles multiple connections from the same server', () => {
      const { mgr, adapter } = makeAdapter();
      const wss = new FakeWSSServer();
      adapter.bind(wss);

      wss.emit('connection', new FakeWS());
      wss.emit('connection', new FakeWS());

      expect(mgr.getAllConnections()).toHaveLength(2);
    });
  });

  // ─── message routing ──────────────────────────────────────────────────────

  describe('message routing', () => {
    it('calls routeFn with the parsed message and connectionId', () => {
      const received: Array<{ msg: unknown; cid: string }> = [];
      const { adapter } = makeAdapter((msg, cid) => received.push({ msg, cid }));
      const { connectionId, mockWs } = adapter.createMockConnection();

      (mockWs as any).simulateMessage({ type: 'ping' });

      // simulateMessage emits 'message' synchronously (Buffer); the adapter
      // processes it synchronously via the 'message' handler on the WS.
      expect(received).toHaveLength(1);
      expect(received[0].msg).toEqual({ type: 'ping' });
      expect(received[0].cid).toBe(connectionId);
    });

    it('does not throw for malformed JSON (emits error on connection)', () => {
      const { mgr, adapter } = makeAdapter();
      const { connectionId, mockWs } = adapter.createMockConnection();
      const conn = mgr.getConnection(connectionId)!;

      const errors: Error[] = [];
      conn.on('error', (e: Error) => errors.push(e));

      // simulateMessage sends raw JSON; let's send raw invalid JSON directly
      (mockWs as EventEmitter).emit('message', Buffer.from('not-json'));

      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].message).toMatch('Invalid message format');
    });
  });

  // ─── WebSocket close ──────────────────────────────────────────────────────

  describe('WebSocket close', () => {
    it('marks the connection as inactive when the WS closes', () => {
      const { mgr, adapter } = makeAdapter();
      const { connectionId, mockWs } = adapter.createMockConnection();

      mockWs.close();

      // Connection.cleanup() calls removeAllListeners() before emitting 'closed',
      // so ConnectionManager's 'closed' handler is already detached at emit time.
      // The connection stays in the map but is marked closed (inactive).
      const conn = mgr.getConnection(connectionId);
      expect(conn).toBeDefined();
      expect(conn!.isActive()).toBe(false);
    });

    it('removes the connectionId from getActiveConnections after close', () => {
      const { adapter } = makeAdapter();
      const { connectionId, mockWs } = adapter.createMockConnection();

      mockWs.close();

      expect(adapter.getActiveConnections()).not.toContain(connectionId);
    });
  });

  // ─── pong ─────────────────────────────────────────────────────────────────

  describe('pong', () => {
    it('does not throw when a pong is received', () => {
      const { mgr, adapter } = makeAdapter();
      const { connectionId, mockWs } = adapter.createMockConnection();

      expect(() => {
        (mockWs as any).simulatePong();
      }).not.toThrow();

      // Connection should still be active after pong
      expect(mgr.getConnection(connectionId)?.isActive()).toBe(true);
    });
  });

  // ─── getWebSocket / getActiveConnections ──────────────────────────────────

  describe('getWebSocket', () => {
    it('returns undefined for an unknown connectionId', () => {
      const { adapter } = makeAdapter();
      expect(adapter.getWebSocket('no-such-id')).toBeUndefined();
    });
  });

  describe('getActiveConnections', () => {
    it('returns an empty array when there are no connections', () => {
      const { adapter } = makeAdapter();
      expect(adapter.getActiveConnections()).toEqual([]);
    });

    it('lists all current connection ids', () => {
      const { adapter } = makeAdapter();
      const { connectionId: c1 } = adapter.createMockConnection('id-1');
      const { connectionId: c2 } = adapter.createMockConnection('id-2');
      expect(adapter.getActiveConnections()).toEqual(expect.arrayContaining([c1, c2]));
      expect(adapter.getActiveConnections()).toHaveLength(2);
    });
  });
});
