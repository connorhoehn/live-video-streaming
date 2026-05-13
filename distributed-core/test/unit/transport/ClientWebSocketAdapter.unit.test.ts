/**
 * Unit tests for `ClientWebSocketAdapter`.
 *
 * The HTTP / WebSocket server is never started. Instead, tests inject mock
 * WebSocket objects directly into the private `connections` map so the
 * public API can be exercised without binding any port.
 *
 * Covers:
 *   - constructor: default option values
 *   - sendToClient: active/inactive/unknown/closed WS
 *   - broadcast: sends to all active, respects excludeClientId, returns count
 *   - broadcastToMatching: filter-based targeting
 *   - getConnectedClients: returns known ids
 *   - getConnectionCount: reflects connection map size
 *   - getConnectionInfo: returns connection or undefined
 *   - disconnectClient: calls ws.close(), returns false for unknown
 *   - handleNewConnection (via private): max-connections guard, emits client-connected
 *   - handleClientMessage (via private): valid JSON, invalid JSON (parse error event)
 */

import { EventEmitter } from 'events';
import {
  ClientWebSocketAdapter,
  ClientConnection,
} from '../../../src/transport/adapters/ClientWebSocketAdapter';

// ─── Minimal mock WebSocket ───────────────────────────────────────────────────

const WS_OPEN = 1;
const WS_CLOSED = 3;

class MockWS extends EventEmitter {
  readyState: number;
  sent: string[] = [];
  pinged = 0;
  closed = false;
  closeCode?: number;
  closeReason?: string;

  constructor(open = true) {
    super();
    this.readyState = open ? WS_OPEN : WS_CLOSED;
  }

  send(data: string): void { this.sent.push(data); }
  ping(): void { this.pinged++; }
  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = WS_CLOSED;
    this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
  }
}

// ─── Helper: inject a mock connection ────────────────────────────────────────

function inject(
  adapter: ClientWebSocketAdapter,
  id: string,
  ws: MockWS,
  metadata: Record<string, any> = {},
): ClientConnection {
  const conn: ClientConnection = {
    id, ws: ws as any, isActive: ws.readyState === WS_OPEN,
    lastActivity: Date.now(), metadata,
  };
  (adapter as any).connections.set(id, conn);
  return conn;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ClientWebSocketAdapter', () => {
  let adapter: ClientWebSocketAdapter;

  beforeEach(() => {
    adapter = new ClientWebSocketAdapter({ enableLogging: false });
  });

  // ─── constructor defaults ─────────────────────────────────────────────────

  describe('constructor defaults', () => {
    it('uses port 3001 by default', () => {
      expect((adapter as any).options.port).toBe(3001);
    });

    it('uses path /ws by default', () => {
      expect((adapter as any).options.path).toBe('/ws');
    });

    it('uses maxConnections 1000 by default', () => {
      expect((adapter as any).options.maxConnections).toBe(1000);
    });

    it('accepts option overrides', () => {
      const a = new ClientWebSocketAdapter({ port: 9000, maxConnections: 10 });
      expect((a as any).options.port).toBe(9000);
      expect((a as any).options.maxConnections).toBe(10);
    });
  });

  // ─── sendToClient ─────────────────────────────────────────────────────────

  describe('sendToClient', () => {
    it('sends to an open active connection and returns true', () => {
      const ws = new MockWS();
      inject(adapter, 'c1', ws);
      const result = adapter.sendToClient('c1', { type: 'ping', data: {} });
      expect(result).toBe(true);
      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0])).toMatchObject({ type: 'ping' });
    });

    it('returns false for an unknown clientId', () => {
      expect(adapter.sendToClient('nope', { type: 'ping', data: {} })).toBe(false);
    });

    it('returns false when connection is inactive', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'c2', ws);
      conn.isActive = false;
      expect(adapter.sendToClient('c2', { type: 'ping', data: {} })).toBe(false);
      expect(ws.sent).toHaveLength(0);
    });

    it('returns false when ws is not OPEN (readyState !== 1)', () => {
      const ws = new MockWS(false); // starts closed
      inject(adapter, 'c3', ws);
      expect(adapter.sendToClient('c3', { type: 'ping', data: {} })).toBe(false);
    });
  });

  // ─── broadcast ───────────────────────────────────────────────────────────

  describe('broadcast', () => {
    it('sends to all active open connections and returns count', () => {
      const ws1 = new MockWS();
      const ws2 = new MockWS();
      inject(adapter, 'b1', ws1);
      inject(adapter, 'b2', ws2);
      const count = adapter.broadcast({ type: 'hello', data: {} });
      expect(count).toBe(2);
      expect(ws1.sent).toHaveLength(1);
      expect(ws2.sent).toHaveLength(1);
    });

    it('excludes the specified clientId', () => {
      const ws1 = new MockWS();
      const ws2 = new MockWS();
      inject(adapter, 'ex1', ws1);
      inject(adapter, 'ex2', ws2);
      const count = adapter.broadcast({ type: 'msg', data: {} }, 'ex2');
      expect(count).toBe(1);
      expect(ws1.sent).toHaveLength(1);
      expect(ws2.sent).toHaveLength(0);
    });

    it('returns 0 when there are no connections', () => {
      expect(adapter.broadcast({ type: 'msg', data: {} })).toBe(0);
    });

    it('skips inactive connections', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'dead', ws);
      conn.isActive = false;
      expect(adapter.broadcast({ type: 'msg', data: {} })).toBe(0);
    });
  });

  // ─── broadcastToMatching ─────────────────────────────────────────────────

  describe('broadcastToMatching', () => {
    it('only sends to connections that pass the filter', () => {
      const ws1 = new MockWS();
      const ws2 = new MockWS();
      inject(adapter, 'm1', ws1, { role: 'admin' });
      inject(adapter, 'm2', ws2, { role: 'user' });

      const count = adapter.broadcastToMatching(
        { type: 'admin-only', data: {} },
        (conn) => conn.metadata.role === 'admin',
      );
      expect(count).toBe(1);
      expect(ws1.sent).toHaveLength(1);
      expect(ws2.sent).toHaveLength(0);
    });
  });

  // ─── getConnectedClients ──────────────────────────────────────────────────

  describe('getConnectedClients', () => {
    it('returns all client ids', () => {
      inject(adapter, 'id-1', new MockWS());
      inject(adapter, 'id-2', new MockWS());
      expect(adapter.getConnectedClients()).toEqual(expect.arrayContaining(['id-1', 'id-2']));
      expect(adapter.getConnectedClients()).toHaveLength(2);
    });

    it('returns empty array when no connections', () => {
      expect(adapter.getConnectedClients()).toEqual([]);
    });
  });

  // ─── getConnectionCount ───────────────────────────────────────────────────

  describe('getConnectionCount', () => {
    it('reflects the current connection map size', () => {
      expect(adapter.getConnectionCount()).toBe(0);
      inject(adapter, 'cnt1', new MockWS());
      expect(adapter.getConnectionCount()).toBe(1);
      inject(adapter, 'cnt2', new MockWS());
      expect(adapter.getConnectionCount()).toBe(2);
    });
  });

  // ─── getConnectionInfo ────────────────────────────────────────────────────

  describe('getConnectionInfo', () => {
    it('returns the connection for a known id', () => {
      const conn = inject(adapter, 'info1', new MockWS());
      expect(adapter.getConnectionInfo('info1')).toBe(conn);
    });

    it('returns undefined for an unknown id', () => {
      expect(adapter.getConnectionInfo('no-such-id')).toBeUndefined();
    });
  });

  // ─── disconnectClient ─────────────────────────────────────────────────────

  describe('disconnectClient', () => {
    it('calls ws.close() and returns true for a known client', () => {
      const ws = new MockWS();
      inject(adapter, 'disc1', ws);
      const result = adapter.disconnectClient('disc1', 1001, 'bye');
      expect(result).toBe(true);
      expect(ws.closeCode).toBe(1001);
      expect(ws.closeReason).toBe('bye');
    });

    it('returns false for an unknown clientId', () => {
      expect(adapter.disconnectClient('nobody')).toBe(false);
    });
  });

  // ─── handleNewConnection ──────────────────────────────────────────────────

  describe('handleNewConnection (via private)', () => {
    function makeRequest(addr = '127.0.0.1') {
      return { socket: { remoteAddress: addr, remotePort: 12345 }, headers: {} };
    }

    it('emits client-connected with clientId and adds to connections', () => {
      const ws = new MockWS();
      const events: any[] = [];
      adapter.on('client-connected', (e) => events.push(e));

      (adapter as any).handleNewConnection(ws, makeRequest());

      expect(adapter.getConnectionCount()).toBe(1);
      expect(events).toHaveLength(1);
      expect(typeof events[0].clientId).toBe('string');
    });

    it('sends a welcome message to the new client', () => {
      const ws = new MockWS();
      (adapter as any).handleNewConnection(ws, makeRequest());
      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0])).toMatchObject({ type: 'welcome' });
    });

    it('rejects connection when maxConnections is reached', () => {
      // Fill to max
      const adapterLimited = new ClientWebSocketAdapter({ maxConnections: 1, enableLogging: false });
      inject(adapterLimited, 'existing', new MockWS());

      const ws = new MockWS();
      (adapterLimited as any).handleNewConnection(ws, makeRequest());

      // Should close the new WS, not add it
      expect(ws.closed).toBe(true);
      expect(adapterLimited.getConnectionCount()).toBe(1);
    });
  });

  // ─── handleClientMessage ─────────────────────────────────────────────────

  describe('handleClientMessage (via private)', () => {
    it('emits client-message with parsed payload', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'msg1', ws);
      const received: any[] = [];
      adapter.on('client-message', (e) => received.push(e));

      (adapter as any).handleClientMessage(conn, Buffer.from(JSON.stringify({ type: 'greet' })));

      expect(received).toHaveLength(1);
      expect(received[0].message.type).toBe('greet');
      expect(received[0].clientId).toBe('msg1');
    });

    it('emits message-parse-error for invalid JSON and replies with error', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'bad1', ws);
      const errors: any[] = [];
      adapter.on('message-parse-error', (e) => errors.push(e));

      (adapter as any).handleClientMessage(conn, Buffer.from('not json'));

      expect(errors).toHaveLength(1);
      expect(errors[0].clientId).toBe('bad1');
      // Adapter sends back an error message
      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0])).toMatchObject({ type: 'error' });
    });

    it('updates lastActivity timestamp on message', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'activity1', ws);
      const before = conn.lastActivity;

      // Wait a tick to ensure timestamp changes
      const now = Date.now() + 10;
      jest.spyOn(Date, 'now').mockReturnValue(now);

      (adapter as any).handleClientMessage(conn, Buffer.from(JSON.stringify({ type: 'test' })));

      expect(conn.lastActivity).toBe(now);
      jest.restoreAllMocks();
    });
  });

  // ─── handleConnectionError ───────────────────────────────────────────────

  describe('handleConnectionError (via private)', () => {
    it('marks connection inactive and emits connection-error', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'err1', ws);
      const errors: any[] = [];
      adapter.on('connection-error', (e) => errors.push(e));

      const testError = new Error('socket error');
      (adapter as any).handleConnectionError(conn, testError);

      expect(conn.isActive).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0].error).toBe(testError);
      expect(errors[0].clientId).toBe('err1');
    });

    it('closes the connection', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'err2', ws);

      (adapter as any).handleConnectionError(conn, new Error('fail'));

      expect(ws.closed).toBe(true);
    });
  });

  // ─── handleConnectionClose ───────────────────────────────────────────────

  describe('handleConnectionClose (via private)', () => {
    it('marks connection inactive, removes from map, and emits client-disconnected', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'close1', ws);
      const events: any[] = [];
      adapter.on('client-disconnected', (e) => events.push(e));

      (adapter as any).handleConnectionClose(conn, 1000, Buffer.from('normal'));

      expect(conn.isActive).toBe(false);
      expect(adapter.getConnectionCount()).toBe(0);
      expect(events).toHaveLength(1);
      expect(events[0].clientId).toBe('close1');
      expect(events[0].code).toBe(1000);
      expect(events[0].reason).toBe('normal');
    });
  });

  // ─── closeConnection ──────────────────────────────────────────────────────

  describe('closeConnection (via private)', () => {
    it('closes an open WebSocket', async () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'toclose', ws);

      await (adapter as any).closeConnection(conn);

      expect(ws.closed).toBe(true);
    });

    it('does not throw if WebSocket is already closed', async () => {
      const ws = new MockWS(false); // already closed
      const conn = inject(adapter, 'alreadyclosed', ws);

      await expect((adapter as any).closeConnection(conn)).resolves.not.toThrow();
    });
  });

  // ─── sendToClient error path ──────────────────────────────────────────────

  describe('sendToClient error handling', () => {
    it('emits send-error when serialization fails', () => {
      const ws = new MockWS();
      inject(adapter, 'fail1', ws);
      const errors: any[] = [];
      adapter.on('send-error', (e) => errors.push(e));

      // Create a circular reference to force JSON.stringify to throw
      const circular: any = { type: 'test' };
      circular.self = circular;

      const result = adapter.sendToClient('fail1', circular);

      expect(result).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0].clientId).toBe('fail1');
    });
  });

  // ─── setupConnectionHandlers ──────────────────────────────────────────────

  describe('setupConnectionHandlers (via private)', () => {
    it('registers message, error, close, and pong handlers', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'setup1', ws);

      // Spy on EventEmitter.on to verify handlers are registered
      const onSpy = jest.spyOn(ws, 'on');

      (adapter as any).setupConnectionHandlers(conn);

      expect(onSpy).toHaveBeenCalledWith('message', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('error', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('close', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('pong', expect.any(Function));
    });

    it('pong handler updates lastActivity', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'pong1', ws);
      const before = conn.lastActivity;

      (adapter as any).setupConnectionHandlers(conn);

      const now = Date.now() + 100;
      jest.spyOn(Date, 'now').mockReturnValue(now);

      // Trigger the pong event
      ws.emit('pong');

      expect(conn.lastActivity).toBe(now);
      jest.restoreAllMocks();
    });
  });

  // ─── startHeartbeat / stopHeartbeat ───────────────────────────────────────

  describe('heartbeat management', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('startHeartbeat sends pings to active connections at interval', () => {
      const ws1 = new MockWS();
      const ws2 = new MockWS();
      inject(adapter, 'hb1', ws1);
      inject(adapter, 'hb2', ws2);

      (adapter as any).startHeartbeat();

      expect(ws1.pinged).toBe(0);
      expect(ws2.pinged).toBe(0);

      // Fast-forward by one ping interval
      jest.advanceTimersByTime((adapter as any).options.pingInterval);

      expect(ws1.pinged).toBe(1);
      expect(ws2.pinged).toBe(1);
    });

    it('closes stale connections after 2x pingInterval inactivity', () => {
      const ws = new MockWS();
      const conn = inject(adapter, 'stale1', ws);

      // Set lastActivity to old timestamp
      conn.lastActivity = Date.now() - (adapter as any).options.pingInterval * 3;

      (adapter as any).startHeartbeat();

      // Trigger the heartbeat check
      jest.advanceTimersByTime((adapter as any).options.pingInterval);

      expect(ws.closed).toBe(true);
    });

    it('stopHeartbeat clears the interval', () => {
      (adapter as any).startHeartbeat();
      const timerId = (adapter as any).heartbeatTimer;
      expect(timerId).toBeDefined();

      (adapter as any).stopHeartbeat();

      expect((adapter as any).heartbeatTimer).toBeUndefined();
    });
  });

  // ─── start / stop lifecycle ───────────────────────────────────────────────

  describe('start / stop lifecycle', () => {
    let testAdapter: ClientWebSocketAdapter;

    beforeEach(() => {
      // Use a random port to avoid conflicts
      const randomPort = 9000 + Math.floor(Math.random() * 1000);
      testAdapter = new ClientWebSocketAdapter({
        port: randomPort,
        enableLogging: false,
        pingInterval: 5000
      });
    });

    afterEach(async () => {
      if ((testAdapter as any).isStarted) {
        await testAdapter.stop();
      }
    });

    it('start() creates server and emits started event', async () => {
      const events: any[] = [];
      testAdapter.on('started', (e) => events.push(e));

      await testAdapter.start();

      expect((testAdapter as any).isStarted).toBe(true);
      expect((testAdapter as any).server).toBeDefined();
      expect((testAdapter as any).wss).toBeDefined();
      expect(events).toHaveLength(1);
      expect(events[0].port).toBeGreaterThan(0);
    });

    it('start() is idempotent - calling twice does nothing', async () => {
      await testAdapter.start();
      const server1 = (testAdapter as any).server;

      await testAdapter.start();
      const server2 = (testAdapter as any).server;

      expect(server1).toBe(server2);
    });

    it('stop() closes all connections and emits stopped event', async () => {
      await testAdapter.start();

      const ws = new MockWS();
      inject(testAdapter, 'cleanup1', ws);

      const events: any[] = [];
      testAdapter.on('stopped', () => events.push('stopped'));

      await testAdapter.stop();

      expect((testAdapter as any).isStarted).toBe(false);
      expect(events).toHaveLength(1);
      expect(ws.closed).toBe(true);
    });

    it('stop() is idempotent - calling twice does nothing', async () => {
      await testAdapter.start();
      await testAdapter.stop();

      // Second stop should not throw
      await expect(testAdapter.stop()).resolves.not.toThrow();
    });
  });
});
