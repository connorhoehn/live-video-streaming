/**
 * Additional unit tests for src/transport/adapters/WebSocketAdapter.
 * Covers paths not reached by WebSocketAdapter.tls.unit.test.ts:
 *   - pre-start accessors (getLocalNodeInfo, getStats, getConnectedNodes,
 *     supportsPeerBackpressure, getOutboundBufferSize, onMessage/removeMessageListener)
 *   - send() throws NotStartedError when not started
 *   - send() non-gossip without target throws
 *   - send() gossip broadcast emits broadcast-no-connections when no peers
 *   - send() gossip without recipient throws
 *   - start() / stop() idempotence
 *   - handleMessage() gossip path vs plain message path
 *   - handleMessage() wire-version rejection
 *   - handleMessage() parse error
 *   - handleConnection() max-connections rejection
 *   - handleServerError()
 *   - handlePong() marks isAlive
 *   - startHeartbeat: terminates stale connections
 *   - circuit-breaker state-change delegation
 */

import { WebSocketAdapter } from '../../../src/transport/adapters/WebSocketAdapter';
import { MessageType } from '../../../src/types';
import type { NodeId, Message } from '../../../src/types';

// Mock CircuitBreaker and RetryManager so tests are purely synchronous
// without real retry / circuit-open delays.
jest.mock('../../../src/transport/CircuitBreaker', () => ({
  CircuitBreaker: jest.fn().mockImplementation(({ name }: { name: string }) => {
    const { EventEmitter } = require('events');
    const ee = new EventEmitter();
    return {
      execute: jest.fn().mockImplementation(async (fn: () => Promise<void>) => fn()),
      destroy: jest.fn(),
      on: ee.on.bind(ee),
      emit: ee.emit.bind(ee),
      _ee: ee,
    };
  }),
}));

jest.mock('../../../src/transport/RetryManager', () => ({
  RetryManager: jest.fn().mockImplementation(() => ({
    execute: jest.fn().mockImplementation(async (fn: () => Promise<void>) => fn()),
    destroy: jest.fn(),
  })),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAdapter(opts: { port?: number; maxConnections?: number } = {}): WebSocketAdapter {
  const nodeId: NodeId = { id: 'test-node', address: '127.0.0.1', port: 0 };
  return new WebSocketAdapter(nodeId, {
    port: opts.port ?? 0,
    host: '127.0.0.1',
    enableLogging: false,
    enableCompression: false,
    ...(opts.maxConnections !== undefined && { maxConnections: opts.maxConnections }),
  });
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    type: MessageType.PING,
    data: {},
    sender: { id: 'peer-1', address: '127.0.0.1', port: 9100 },
    timestamp: Date.now(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pre-start accessors
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — pre-start accessors', () => {
  it('getLocalNodeInfo() returns the nodeId passed to constructor', () => {
    const adapter = makeAdapter();
    const info = adapter.getLocalNodeInfo();
    expect(info.id).toBe('test-node');
    expect(info.address).toBe('127.0.0.1');
  });

  it('getStats() reflects isStarted=false before start()', () => {
    const adapter = makeAdapter();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(false);
    expect(stats.activeConnections).toBe(0);
    expect(stats.totalConnections).toBe(0);
  });

  it('getConnectedNodes() returns [] before start()', () => {
    const adapter = makeAdapter();
    expect(adapter.getConnectedNodes()).toEqual([]);
  });

  it('supportsPeerBackpressure() returns true', () => {
    const adapter = makeAdapter();
    expect(adapter.supportsPeerBackpressure()).toBe(true);
  });

  it('getOutboundBufferSize() returns undefined for unknown node', () => {
    const adapter = makeAdapter();
    const target: NodeId = { id: 'no-such-node', address: '127.0.0.1', port: 9999 };
    expect(adapter.getOutboundBufferSize(target)).toBeUndefined();
  });

  it('onMessage() and removeMessageListener() register / unregister without throwing', () => {
    const adapter = makeAdapter();
    const handler = jest.fn();
    expect(() => adapter.onMessage(handler)).not.toThrow();
    expect(() => adapter.removeMessageListener(handler)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// send() before start
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — send() before start', () => {
  it('throws NotStartedError when adapter is not started', async () => {
    const adapter = makeAdapter();
    const msg = makeMessage();
    await expect(adapter.send(msg, { id: 'peer', address: '127.0.0.1', port: 9100 }))
      .rejects.toThrow('not started');
  });
});

// ---------------------------------------------------------------------------
// start() / stop() idempotence (ephemeral port)
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — start / stop idempotence', () => {
  let adapter: WebSocketAdapter;

  afterEach(async () => {
    try { await adapter.stop(); } catch { /* already stopped */ }
  });

  it('start() is idempotent (second call is a no-op)', async () => {
    adapter = makeAdapter();
    await adapter.start();
    await adapter.start(); // should not throw or re-bind
    expect(adapter.getStats().isStarted).toBe(true);
  });

  it('stop() is idempotent (second call is a no-op)', async () => {
    adapter = makeAdapter();
    await adapter.start();
    await adapter.stop();
    await adapter.stop(); // should not throw
    expect(adapter.getStats().isStarted).toBe(false);
  });

  it('getStats() reflects isStarted=true after start()', async () => {
    adapter = makeAdapter();
    await adapter.start();
    const stats = adapter.getStats();
    expect(stats.isStarted).toBe(true);
    expect(stats.port).toBeGreaterThan(0);
    expect(stats.host).toBe('127.0.0.1');
  });

  it('emits "started" event when starting', async () => {
    adapter = makeAdapter();
    const started: any[] = [];
    adapter.on('started', (e) => started.push(e));
    await adapter.start();
    expect(started).toHaveLength(1);
    expect(started[0].port).toBeGreaterThan(0);
  });

  it('emits "stopped" event when stopping', async () => {
    adapter = makeAdapter();
    await adapter.start();
    const stopped: any[] = [];
    adapter.on('stopped', (e) => stopped.push(e));
    await adapter.stop();
    expect(stopped).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// send() with gossip messages (via started adapter + injected connections)
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — send() gossip broadcast', () => {
  let adapter: WebSocketAdapter;

  beforeEach(async () => {
    adapter = makeAdapter();
    await adapter.start();
  });

  afterEach(async () => {
    await adapter.stop();
  });

  it('emits broadcast-no-connections when no active connections exist', async () => {
    const events: any[] = [];
    adapter.on('broadcast-no-connections', (e) => events.push(e));

    const gossipMsg = {
      isBroadcast: () => true,
      header: { id: 'gossip-1', recipient: null },
    } as any;

    await adapter.send(gossipMsg);
    expect(events).toHaveLength(1);
  });

  it('throws when gossip message has no recipient and is not broadcast', async () => {
    const gossipMsg = {
      isBroadcast: () => false,
      header: { id: 'gossip-2', recipient: null },
    } as any;

    await expect(adapter.send(gossipMsg)).rejects.toThrow('recipient');
  });

  it('throws when plain message is sent without target', async () => {
    const msg = makeMessage();
    // No target provided
    await expect(adapter.send(msg)).rejects.toThrow(/requires a target/);
  });
});

// ---------------------------------------------------------------------------
// handleMessage() paths via a real started adapter with injected connections
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — handleMessage() via injected connections', () => {
  let adapter: WebSocketAdapter;

  beforeEach(async () => {
    adapter = makeAdapter();
    await adapter.start();
  });

  afterEach(async () => {
    await adapter.stop();
  });

  function injectConnection(nodeId: string = 'injected-peer'): any {
    const { EventEmitter } = require('events');
    const mockWs = new EventEmitter();
    mockWs.readyState = 1; // OPEN
    mockWs.ping = jest.fn();
    mockWs.send = jest.fn((data: any, cb: any) => cb?.());
    mockWs.terminate = jest.fn();
    mockWs.close = jest.fn();
    mockWs.bufferedAmount = 0;

    const conn = {
      ws: mockWs,
      nodeId: { id: nodeId, address: '127.0.0.1', port: 9100 },
      isActive: true,
      lastActivity: Date.now(),
      isAlive: true,
    };
    (adapter as any).connections.set(nodeId, conn);
    // Wire message/error/close/pong handlers just like the real handleConnection does.
    (adapter as any).setupConnectionHandlers(conn);
    return { mockWs, conn };
  }

  it('emits "message" for a valid plain Message envelope', () => {
    const { mockWs } = injectConnection('msg-peer');
    const received: any[] = [];
    adapter.on('message', (msg) => received.push(msg));

    const msg = makeMessage({ sender: { id: 'msg-peer', address: '127.0.0.1', port: 9100 } });
    // Stamp wire version as the production code does
    const stamped = (WebSocketAdapter as any).stampWireVersion(msg);
    mockWs.emit('message', Buffer.from(JSON.stringify(stamped)));

    expect(received).toHaveLength(1);
    expect(received[0].id).toBe('msg-1');
  });

  it('emits "message-rejected" when wire-version is not accepted', () => {
    const { mockWs } = injectConnection('version-peer');
    const rejected: any[] = [];
    adapter.on('message-rejected', (e) => rejected.push(e));

    // v outside SUPPORTED_WIRE_VERSIONS [1, 2] → rejected
    const msg = { ...makeMessage(), v: 9999 };
    mockWs.emit('message', Buffer.from(JSON.stringify(msg)));

    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBe('wire-format-version');
  });

  it('emits "message-parse-error" for malformed JSON', () => {
    const { mockWs } = injectConnection('parse-err-peer');
    const errors: any[] = [];
    adapter.on('message-parse-error', (e) => errors.push(e));

    mockWs.emit('message', Buffer.from('not-json-at-all'));
    expect(errors).toHaveLength(1);
  });

  it('re-keys connection when real nodeId is discovered from message sender', () => {
    const { mockWs } = injectConnection('temp-seed-id');
    const discovered: any[] = [];
    adapter.on('node-id-discovered', (e) => discovered.push(e));

    const realId = 'real-peer-id';
    const msg = makeMessage({ sender: { id: realId, address: '127.0.0.1', port: 9100 } });
    const stamped = (WebSocketAdapter as any).stampWireVersion(msg);
    mockWs.emit('message', Buffer.from(JSON.stringify(stamped)));

    expect(discovered).toHaveLength(1);
    expect(discovered[0].oldId).toBe('temp-seed-id');
    expect(discovered[0].realId).toBe(realId);
    // Connection should be re-keyed
    expect((adapter as any).connections.has(realId)).toBe(true);
    expect((adapter as any).connections.has('temp-seed-id')).toBe(false);
  });

  it('handles pong by setting isAlive=true on connection', () => {
    const { mockWs, conn } = injectConnection('pong-peer');
    conn.isAlive = false; // simulate un-acked ping

    mockWs.emit('pong');
    expect(conn.isAlive).toBe(true);
  });

  it('getOutboundBufferSize() returns bufferedAmount for active connection', () => {
    const { conn } = injectConnection('buf-peer');
    conn.ws.bufferedAmount = 512;
    const target: NodeId = { id: 'buf-peer', address: '127.0.0.1', port: 9100 };
    expect(adapter.getOutboundBufferSize(target)).toBe(512);
  });

  it('getConnectedNodes() includes the injected active connection', () => {
    injectConnection('active-node');
    const nodes = adapter.getConnectedNodes();
    expect(nodes.map((n) => n.id)).toContain('active-node');
  });

  it('getStats() shows correct activeConnections count', () => {
    injectConnection('stats-node-1');
    injectConnection('stats-node-2');
    const stats = adapter.getStats();
    expect(stats.activeConnections).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// handleConnection() max-connections path
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — handleConnection() max-connections rejection', () => {
  it('closes the connection when maxConnections is reached', async () => {
    const adapter = makeAdapter({ maxConnections: 1 });
    await adapter.start();

    try {
      // Fill up to the limit with an injected (inactive) fake connection
      const fakeConn = {
        ws: { readyState: 1, ping: jest.fn(), close: jest.fn(), terminate: jest.fn(), on: jest.fn() },
        nodeId: { id: 'filler', address: '0.0.0.0', port: 9000 },
        isActive: true, lastActivity: Date.now(), isAlive: true,
      };
      (adapter as any).connections.set('filler', fakeConn);

      // Now simulate a new incoming connection that should be rejected
      const mockWs = {
        close: jest.fn(),
        on: jest.fn(),
        readyState: 1,
      };
      const mockRequest = {
        socket: { remoteAddress: '127.0.0.1', remotePort: 12345 },
      };

      (adapter as any).handleConnection(mockWs, mockRequest);

      expect(mockWs.close).toHaveBeenCalledWith(1013, 'Server overloaded');
    } finally {
      await adapter.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// handleServerError()
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — handleServerError()', () => {
  it('emits server-error event', async () => {
    const adapter = makeAdapter();
    await adapter.start();
    try {
      const errors: Error[] = [];
      adapter.on('server-error', (e) => errors.push(e));
      (adapter as any).handleServerError(new Error('test server error'));
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toBe('test server error');
    } finally {
      await adapter.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// heartbeat — terminates stale (unresponsive) connections
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — startHeartbeat stale connection', () => {
  it('terminates a connection that did not pong back', async () => {
    jest.useFakeTimers();
    const adapter = makeAdapter();
    await adapter.start();

    try {
      const { EventEmitter } = require('events');
      const mockWs = new EventEmitter();
      mockWs.readyState = 1;
      mockWs.ping = jest.fn();
      mockWs.send = jest.fn();
      mockWs.close = jest.fn();
      mockWs.terminate = jest.fn();
      mockWs.bufferedAmount = 0;

      const conn = {
        ws: mockWs,
        nodeId: { id: 'stale-node', address: '127.0.0.1', port: 9100 },
        isActive: true,
        lastActivity: Date.now(),
        isAlive: false, // ← did not respond to last ping
      };
      (adapter as any).connections.set('stale-node', conn);

      // Advance past pingInterval to trigger heartbeat
      jest.advanceTimersByTime(35_000);

      expect(mockWs.terminate).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      await adapter.stop();
    }
  });

  it('sends ping to alive connections', async () => {
    jest.useFakeTimers();
    const adapter = makeAdapter();
    await adapter.start();

    try {
      const { EventEmitter } = require('events');
      const mockWs = new EventEmitter();
      mockWs.readyState = 1;
      mockWs.ping = jest.fn();
      mockWs.send = jest.fn();
      mockWs.close = jest.fn();
      mockWs.terminate = jest.fn();
      mockWs.bufferedAmount = 0;

      const conn = {
        ws: mockWs,
        nodeId: { id: 'alive-node', address: '127.0.0.1', port: 9100 },
        isActive: true,
        lastActivity: Date.now(),
        isAlive: true, // ← responded to last ping
      };
      (adapter as any).connections.set('alive-node', conn);

      jest.advanceTimersByTime(35_000);

      expect(mockWs.ping).toHaveBeenCalled();
      expect(conn.isAlive).toBe(false); // set to false pending pong
    } finally {
      jest.useRealTimers();
      await adapter.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// circuit-breaker state-change delegation
// ---------------------------------------------------------------------------

describe('WebSocketAdapter — circuit-breaker state-change delegation', () => {
  it('re-emits circuit-breaker-state-change from the adapter', () => {
    const adapter = makeAdapter();
    const changes: any[] = [];
    adapter.on('circuit-breaker-state-change', (e) => changes.push(e));

    // Trigger via the internal circuitBreaker's _ee
    const cb = (adapter as any).circuitBreaker;
    cb.emit('state-change', { from: 'closed', to: 'open' });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ from: 'closed', to: 'open' });
  });
});
