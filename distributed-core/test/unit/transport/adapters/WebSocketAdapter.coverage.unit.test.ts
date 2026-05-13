/**
 * Coverage-gap tests for WebSocketAdapter (src/transport/adapters/WebSocketAdapter.ts).
 * Targets uncovered lines: 133, 145-146, 182-183, 200, 228, 231, 238-239,
 * 262-267, 272, 279-312, 343-344, 367, 409-410, 448-450, 471, 478-479,
 * 500, 511, 575-576.
 *
 * Strategy: mock ws module + CircuitBreaker/RetryManager to exercise error
 * paths, broadcast logic, sendToNode, closeConnection states, heartbeat
 * error/logging paths, and the enableLogging branches.
 */

import { EventEmitter } from 'events';
import { WebSocketAdapter } from '../../../../src/transport/adapters/WebSocketAdapter';
import { GossipMessage, MessageType as GossipMessageType, MessagePriority } from '../../../../src/gossip/transport/GossipMessage';
import { MessageType } from '../../../../src/types';
import type { NodeId, Message } from '../../../../src/types';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock('../../../../src/transport/CircuitBreaker', () => ({
  CircuitBreaker: jest.fn().mockImplementation(() => {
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

jest.mock('../../../../src/transport/RetryManager', () => ({
  RetryManager: jest.fn().mockImplementation(() => ({
    execute: jest.fn().mockImplementation(async (fn: () => Promise<void>) => fn()),
    destroy: jest.fn(),
  })),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeNodeId(id = 'test-node'): NodeId {
  return { id, address: '127.0.0.1', port: 0 };
}

function makeAdapter(opts: {
  port?: number;
  maxConnections?: number;
  enableLogging?: boolean;
  pingInterval?: number;
} = {}): WebSocketAdapter {
  return new WebSocketAdapter(makeNodeId(), {
    port: opts.port ?? 0,
    host: '127.0.0.1',
    enableLogging: opts.enableLogging ?? false,
    enableCompression: false,
    maxConnections: opts.maxConnections,
    pingInterval: opts.pingInterval,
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

function createMockWs(readyState = 1) {
  const mockWs = new EventEmitter() as any;
  mockWs.readyState = readyState;
  mockWs.ping = jest.fn();
  mockWs.send = jest.fn((_data: any, cb: any) => cb?.());
  mockWs.terminate = jest.fn();
  mockWs.close = jest.fn();
  mockWs.bufferedAmount = 0;
  return mockWs;
}

function injectConnection(
  adapter: WebSocketAdapter,
  nodeId: string = 'injected-peer',
  opts: { readyState?: number; isActive?: boolean; isAlive?: boolean } = {}
) {
  const mockWs = createMockWs(opts.readyState ?? 1);
  const conn = {
    ws: mockWs,
    nodeId: { id: nodeId, address: '127.0.0.1', port: 9100 },
    isActive: opts.isActive ?? true,
    lastActivity: Date.now(),
    isAlive: opts.isAlive ?? true,
  };
  (adapter as any).connections.set(nodeId, conn);
  (adapter as any).setupConnectionHandlers(conn);
  return { mockWs, conn };
}

function makeGossipMessage(opts: { recipient?: NodeId } = {}): GossipMessage {
  return new GossipMessage(
    GossipMessageType.DATA,
    makeNodeId('sender'),
    { payload: 'test' },
    { recipient: opts.recipient }
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WebSocketAdapter coverage-gap — start() error path (lines 145-146)', () => {
  it('emits start-error and throws when circuitBreaker.execute rejects', async () => {
    const adapter = makeAdapter();
    const cb = (adapter as any).circuitBreaker;
    cb.execute.mockImplementationOnce(async () => {
      throw new Error('bind failed');
    });

    const errors: any[] = [];
    adapter.on('start-error', (e) => errors.push(e));

    await expect(adapter.start()).rejects.toThrow('bind failed');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('bind failed');
  });
});

describe('WebSocketAdapter coverage-gap — stop() error path (lines 182-183)', () => {
  it('emits stop-error and throws when circuitBreaker.destroy() throws', async () => {
    const adapter = makeAdapter();
    // Mark as started without real server
    (adapter as any).isStarted = true;

    // Mock wss and server to avoid NPE
    (adapter as any).wss = { close: (cb: () => void) => cb() };
    (adapter as any).server = { close: (cb: () => void) => cb() };

    // Make circuitBreaker.destroy throw
    (adapter as any).circuitBreaker.destroy = jest.fn(() => {
      throw new Error('destroy exploded');
    });

    const errors: any[] = [];
    adapter.on('stop-error', (e) => errors.push(e));

    await expect(adapter.stop()).rejects.toThrow('destroy exploded');
    expect(errors).toHaveLength(1);
  });
});

describe('WebSocketAdapter coverage-gap — sendToNode with recipient (line 200)', () => {
  it('sends a gossip message to a specific recipient node', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const recipient: NodeId = { id: 'target-node', address: '127.0.0.1', port: 9100 };
    const { mockWs } = injectConnection(adapter, 'target-node');

    const gossipMsg = makeGossipMessage({ recipient });

    await adapter.send(gossipMsg);

    expect(mockWs.send).toHaveBeenCalledTimes(1);
    // Verify it serialized via GossipMessage.serialize()
    const sentData = mockWs.send.mock.calls[0][0];
    expect(sentData).toBeInstanceOf(Buffer);
  });
});

describe('WebSocketAdapter coverage-gap — sendToNode no active connection (lines 262-267)', () => {
  it('throws when no connection exists for the recipient', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const recipient: NodeId = { id: 'missing-node', address: '127.0.0.1', port: 9100 };
    const gossipMsg = makeGossipMessage({ recipient });

    await expect(adapter.send(gossipMsg)).rejects.toThrow(/No active connection/);
  });

  it('throws when connection exists but is inactive', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const recipient: NodeId = { id: 'inactive-node', address: '127.0.0.1', port: 9100 };
    injectConnection(adapter, 'inactive-node', { isActive: false });

    const gossipMsg = makeGossipMessage({ recipient });

    await expect(adapter.send(gossipMsg)).rejects.toThrow(/No active connection/);
  });
});

describe('WebSocketAdapter coverage-gap — sendPlainMessage errors (lines 228, 231, 238-239)', () => {
  it('throws when no active connection to target (line 228)', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const target: NodeId = { id: 'no-conn', address: '127.0.0.1', port: 9100 };
    const msg = makeMessage();

    await expect(adapter.send(msg, target)).rejects.toThrow(/No active connection/);
  });

  it('throws when ws is not in OPEN state (line 231)', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    // readyState = 2 (CLOSING)
    injectConnection(adapter, 'closing-peer', { readyState: 2 });

    const target: NodeId = { id: 'closing-peer', address: '127.0.0.1', port: 9100 };
    const msg = makeMessage();

    await expect(adapter.send(msg, target)).rejects.toThrow(/not open/);
  });

  it('rejects and calls handleConnectionError when ws.send fails (lines 238-239)', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const { mockWs } = injectConnection(adapter, 'send-err-peer');
    const sendErr = new Error('send failed');
    mockWs.send = jest.fn((_data: any, cb: any) => cb(sendErr));

    const connErrors: any[] = [];
    adapter.on('connection-error', (e) => connErrors.push(e));

    const target: NodeId = { id: 'send-err-peer', address: '127.0.0.1', port: 9100 };
    const msg = makeMessage();

    await expect(adapter.send(msg, target)).rejects.toThrow('send failed');
    expect(connErrors).toHaveLength(1);
  });
});

describe('WebSocketAdapter coverage-gap — broadcast with active connections (lines 272, 279-312)', () => {
  it('broadcasts to all active connections and emits broadcast-sent', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const { mockWs: ws1 } = injectConnection(adapter, 'peer-a');
    const { mockWs: ws2 } = injectConnection(adapter, 'peer-b');

    const broadcastSent: any[] = [];
    adapter.on('broadcast-sent', (e) => broadcastSent.push(e));

    const gossipMsg = makeGossipMessage(); // no recipient = broadcast

    await adapter.send(gossipMsg);

    expect(ws1.send).toHaveBeenCalledTimes(1);
    expect(ws2.send).toHaveBeenCalledTimes(1);
    expect(broadcastSent).toHaveLength(1);
    expect(broadcastSent[0].connections).toBe(2);
  });

  it('emits broadcast-error when one connection fails during broadcast (line 283)', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    injectConnection(adapter, 'good-peer');
    const { mockWs: badWs } = injectConnection(adapter, 'bad-peer');
    badWs.readyState = 3; // CLOSED — will trigger "not open" error in sendMessage

    const broadcastErrors: any[] = [];
    adapter.on('broadcast-error', (e) => broadcastErrors.push(e));

    const gossipMsg = makeGossipMessage();
    await adapter.send(gossipMsg);

    expect(broadcastErrors).toHaveLength(1);
    expect(broadcastErrors[0].connection.id).toBe('bad-peer');
  });
});

describe('WebSocketAdapter coverage-gap — sendMessage error path (lines 294-312)', () => {
  it('rejects with error and calls handleConnectionError when ws.send callback has error', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const recipient: NodeId = { id: 'err-send-peer', address: '127.0.0.1', port: 9100 };
    const { mockWs } = injectConnection(adapter, 'err-send-peer');
    const sendErr = new Error('write failed');
    mockWs.send = jest.fn((_data: any, cb: any) => cb(sendErr));

    const connErrors: any[] = [];
    adapter.on('connection-error', (e) => connErrors.push(e));

    const gossipMsg = makeGossipMessage({ recipient });
    await expect(adapter.send(gossipMsg)).rejects.toThrow('write failed');
    expect(connErrors).toHaveLength(1);
  });

  it('emits message-sent on success (lines 306-311)', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const recipient: NodeId = { id: 'ok-peer', address: '127.0.0.1', port: 9100 };
    injectConnection(adapter, 'ok-peer');

    const sent: any[] = [];
    adapter.on('message-sent', (e) => sent.push(e));

    const gossipMsg = makeGossipMessage({ recipient });
    await adapter.send(gossipMsg);

    expect(sent).toHaveLength(1);
    expect(sent[0].nodeId.id).toBe('ok-peer');
  });
});

describe('WebSocketAdapter coverage-gap — createOutgoingConnection error path (lines 343-344)', () => {
  it('rejects when connection emits error before opening', async () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    // createOutgoingConnection constructs `new WebSocket(url)` which immediately
    // tries to connect. Against a non-listening address it fires 'error'.
    const target: NodeId = { id: 'err-node', address: '127.0.0.1', port: 1 };

    await expect(
      (adapter as any).createOutgoingConnection(target)
    ).rejects.toThrow();
  });
});

describe('WebSocketAdapter coverage-gap — handleConnection max-connections with logging (line 367)', () => {
  it('logs rejection message when enableLogging is true', async () => {
    const adapter = makeAdapter({ maxConnections: 1, enableLogging: true });
    (adapter as any).isStarted = true;

    // Fill up the connection limit
    const fillerWs = createMockWs(1);
    const fillerConn = {
      ws: fillerWs,
      nodeId: makeNodeId('filler'),
      isActive: true,
      lastActivity: Date.now(),
      isAlive: true,
    };
    (adapter as any).connections.set('filler', fillerConn);

    const logs: any[] = [];
    adapter.on('log', (e) => logs.push(e));

    const mockWs = { close: jest.fn(), on: jest.fn() };
    const mockRequest = { socket: { remoteAddress: '10.0.0.1', remotePort: 5000 } };

    (adapter as any).handleConnection(mockWs, mockRequest);

    expect(mockWs.close).toHaveBeenCalledWith(1013, 'Server overloaded');
    expect(logs.some((l: any) => l.message.includes('Max connections reached'))).toBe(true);
  });
});

describe('WebSocketAdapter coverage-gap — handleMessage GossipMessage path (lines 409-410)', () => {
  it('emits message-received with deserialized GossipMessage when header.id is present', () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const { mockWs } = injectConnection(adapter, 'gossip-peer');
    const received: any[] = [];
    adapter.on('message-received', (msg) => received.push(msg));

    // Build a gossip message JSON with header.id
    const gossipMsg = makeGossipMessage();
    const json = gossipMsg.toJSON();

    mockWs.emit('message', Buffer.from(JSON.stringify(json)));

    expect(received).toHaveLength(1);
    expect(received[0].header.id).toBe(gossipMsg.header.id);
  });
});

describe('WebSocketAdapter coverage-gap — handleConnectionError (lines 448-450)', () => {
  it('marks connection inactive and emits connection-error', () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const { mockWs, conn } = injectConnection(adapter, 'err-conn-peer');
    const errors: any[] = [];
    adapter.on('connection-error', (e) => errors.push(e));

    const err = new Error('test error');
    mockWs.emit('error', err);

    expect(conn.isActive).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0].error.message).toBe('test error');
  });
});

describe('WebSocketAdapter coverage-gap — handleServerError with logging (line 471)', () => {
  it('emits server-error and logs when enableLogging is true', () => {
    const adapter = makeAdapter({ enableLogging: true });
    (adapter as any).isStarted = true;

    const serverErrors: any[] = [];
    const logs: any[] = [];
    adapter.on('server-error', (e) => serverErrors.push(e));
    adapter.on('log', (e) => logs.push(e));

    (adapter as any).handleServerError(new Error('server kaboom'));

    expect(serverErrors).toHaveLength(1);
    expect(logs.some((l: any) => l.message.includes('server kaboom'))).toBe(true);
  });
});

describe('WebSocketAdapter coverage-gap — closeConnection CONNECTING state (lines 478-479)', () => {
  it('terminates ws when readyState is CONNECTING (0)', () => {
    const adapter = makeAdapter();
    (adapter as any).isStarted = true;

    const mockWs = createMockWs(0); // CONNECTING
    const conn = {
      ws: mockWs,
      nodeId: makeNodeId('connecting-peer'),
      isActive: true,
      lastActivity: Date.now(),
      isAlive: true,
    };
    (adapter as any).connections.set('connecting-peer', conn);

    (adapter as any).closeConnection(conn);

    expect(mockWs.terminate).toHaveBeenCalled();
    expect((adapter as any).connections.has('connecting-peer')).toBe(false);
  });
});

describe('WebSocketAdapter coverage-gap — heartbeat logging for stale (line 500)', () => {
  it('logs stale connection message when enableLogging is true', () => {
    jest.useFakeTimers();
    const adapter = makeAdapter({ enableLogging: true, pingInterval: 1000 });
    (adapter as any).isStarted = true;

    const logs: any[] = [];
    adapter.on('log', (e) => logs.push(e));

    // Start the heartbeat
    (adapter as any).startHeartbeat();

    // Inject a stale connection (isAlive = false)
    const mockWs = createMockWs(1);
    const conn = {
      ws: mockWs,
      nodeId: makeNodeId('stale-logged'),
      isActive: true,
      lastActivity: Date.now(),
      isAlive: false,
    };
    (adapter as any).connections.set('stale-logged', conn);

    jest.advanceTimersByTime(1500);

    expect(mockWs.terminate).toHaveBeenCalled();
    expect(logs.some((l: any) => l.message.includes('Terminating stale connection'))).toBe(true);

    (adapter as any).stopHeartbeat();
    jest.useRealTimers();
  });
});

describe('WebSocketAdapter coverage-gap — heartbeat ping throws (line 511)', () => {
  it('calls handleConnectionError when ping() throws', () => {
    jest.useFakeTimers();
    const adapter = makeAdapter({ pingInterval: 1000 });
    (adapter as any).isStarted = true;

    (adapter as any).startHeartbeat();

    const mockWs = createMockWs(1);
    mockWs.ping = jest.fn(() => { throw new Error('ping failed'); });
    // Need to wire up error handler on mockWs for handleConnectionError
    const conn = {
      ws: mockWs,
      nodeId: makeNodeId('ping-err-peer'),
      isActive: true,
      lastActivity: Date.now(),
      isAlive: true, // alive, so heartbeat will try to ping
    };
    (adapter as any).connections.set('ping-err-peer', conn);

    const connErrors: any[] = [];
    adapter.on('connection-error', (e) => connErrors.push(e));

    jest.advanceTimersByTime(1500);

    expect(connErrors).toHaveLength(1);
    expect(connErrors[0].error.message).toBe('ping failed');

    (adapter as any).stopHeartbeat();
    jest.useRealTimers();
  });
});

describe('WebSocketAdapter coverage-gap — log() with enableLogging (lines 575-576)', () => {
  it('emits log event with component prefix when enableLogging is true', () => {
    const adapter = makeAdapter({ enableLogging: true });

    const logs: any[] = [];
    adapter.on('log', (e) => logs.push(e));

    (adapter as any).log('hello from test');

    expect(logs).toHaveLength(1);
    expect(logs[0].component).toContain('WebSocketAdapter');
    expect(logs[0].message).toBe('hello from test');
  });
});

describe('WebSocketAdapter coverage-gap — start() with enableLogging (line 133)', () => {
  it('logs the listening address when enableLogging is true', async () => {
    const adapter = makeAdapter({ enableLogging: true });

    const logs: any[] = [];
    adapter.on('log', (e) => logs.push(e));

    await adapter.start();

    expect(logs.some((l: any) => l.message.includes('listening on'))).toBe(true);

    await adapter.stop();
  });
});
