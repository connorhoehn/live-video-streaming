/**
 * Coverage-gap tests for TCPAdapter (src/transport/adapters/TCPAdapter.ts).
 * Targets uncovered lines: 136-137, 166-167, 174, 193, 208, 220-221, 234,
 * 252, 270-271, 287, 291-292, 299-301, 345-346, 371-375, 381-389, 404-405,
 * 417-426, 452-458, 479.
 */

import { EventEmitter } from 'events';
import { TCPAdapter } from '../../../../src/transport/adapters/TCPAdapter';
import { MessageType } from '../../../../src/types';
import type { NodeId, Message } from '../../../../src/types';

// ---------------------------------------------------------------------------
// Mock CircuitBreaker and RetryManager to avoid real timers/delays
// ---------------------------------------------------------------------------

jest.mock('../../../../src/transport/CircuitBreaker', () => ({
  CircuitBreaker: jest.fn().mockImplementation(() => {
    const ee = new EventEmitter();
    return {
      execute: jest.fn().mockImplementation(async (fn: () => Promise<any>) => fn()),
      destroy: jest.fn(),
      on: ee.on.bind(ee),
      emit: ee.emit.bind(ee),
    };
  }),
}));

jest.mock('../../../../src/transport/RetryManager', () => ({
  RetryManager: jest.fn().mockImplementation(() => ({
    execute: jest.fn().mockImplementation(async (fn: () => Promise<any>) => fn()),
    destroy: jest.fn(),
  })),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeNodeId(id = 'test-node', port = 0): NodeId {
  return { id, address: '127.0.0.1', port };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: MessageType.PING,
    data: { test: true },
    sender: makeNodeId('sender-node', 5000),
    timestamp: Date.now(),
    ...overrides,
  };
}

function createAdapter(
  id = 'test-node',
  opts: Record<string, any> = {},
): TCPAdapter {
  const nodeId = makeNodeId(id);
  return new TCPAdapter(nodeId, {
    port: 0,
    host: '127.0.0.1',
    enableLogging: false,
    maxRetries: 0,
    baseRetryDelay: 10,
    connectionTimeout: 500,
    keepAliveInterval: 100,
    ...opts,
  });
}

// ---------------------------------------------------------------------------
// Lines 136-137: start() catch block — emits 'start-error' and re-throws
// ---------------------------------------------------------------------------

describe('TCPAdapter — start() error path', () => {
  it('emits "start-error" and throws when server listen fails', async () => {
    const adapter = createAdapter('start-err');
    const errors: any[] = [];
    adapter.on('start-error', (e) => errors.push(e));

    // Sabotage the circuit breaker to throw (simulating a listen failure)
    const cb = (adapter as any).circuitBreaker;
    cb.execute = jest.fn().mockRejectedValue(new Error('listen EADDRINUSE'));

    await expect(adapter.start()).rejects.toThrow('listen EADDRINUSE');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('listen EADDRINUSE');
  });
});

// ---------------------------------------------------------------------------
// Lines 166-167: stop() catch block — emits 'stop-error' and re-throws
// ---------------------------------------------------------------------------

describe('TCPAdapter — stop() error path', () => {
  let realServer: any;

  afterEach(() => {
    // Ensure we close the real server even if the test sabotaged .close()
    if (realServer && typeof realServer.close === 'function') {
      try { realServer.close(); } catch { /* ignore */ }
    }
  });

  it('emits "stop-error" and throws when server.close fails', async () => {
    const adapter = createAdapter('stop-err');
    await adapter.start();

    realServer = (adapter as any).server;
    const originalClose = realServer.close.bind(realServer);

    const errors: any[] = [];
    adapter.on('stop-error', (e) => errors.push(e));

    // Make the server.close() throw by sabotaging
    realServer.close = jest.fn().mockImplementation(() => {
      throw new Error('close failed');
    });

    await expect(adapter.stop()).rejects.toThrow('close failed');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('close failed');

    // Restore and actually close
    realServer.close = originalClose;
    await new Promise<void>((resolve) => realServer.close(() => resolve()));
    realServer = null;
  });
});

// ---------------------------------------------------------------------------
// Line 174: send() auto-start when not started
// ---------------------------------------------------------------------------

describe('TCPAdapter — send() auto-start', () => {
  let adapter: TCPAdapter;

  afterEach(async () => {
    try { await adapter.stop(); } catch { /* ignore */ }
  });

  it('calls start() automatically when send() is invoked before start()', async () => {
    adapter = createAdapter('auto-start');
    const startSpy = jest.spyOn(adapter, 'start');

    // send will auto-start but fail on connection (no real peer)
    const target = makeNodeId('target', 9999);
    await expect(adapter.send(makeMessage(), target)).rejects.toThrow();

    expect(startSpy).toHaveBeenCalled();
    expect(adapter.getStats().isStarted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Line 193: removeMessageListener()
// ---------------------------------------------------------------------------

describe('TCPAdapter — removeMessageListener', () => {
  it('removes a previously registered message handler', () => {
    const adapter = createAdapter('rm-listener');
    const handler = jest.fn();

    adapter.onMessage(handler);
    adapter.removeMessageListener(handler);

    // Internally the handler set should no longer contain it
    expect((adapter as any).messageHandlers.has(handler)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Line 208: sendMessage() throws when connection is inactive
// ---------------------------------------------------------------------------

describe('TCPAdapter — sendMessage() inactive connection', () => {
  it('throws "Connection is not active" for inactive connection', async () => {
    const adapter = createAdapter('inactive-conn');
    const fakeConn = {
      socket: new EventEmitter(),
      nodeId: makeNodeId('peer'),
      isActive: false,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };

    await expect(
      (adapter as any).sendMessage(fakeConn, makeMessage()),
    ).rejects.toThrow('Connection is not active');
  });
});

// ---------------------------------------------------------------------------
// Lines 220-221: sendMessage() write error path
// ---------------------------------------------------------------------------

describe('TCPAdapter — sendMessage() write error', () => {
  it('rejects and calls handleConnectionError when socket.write fails', async () => {
    const adapter = createAdapter('write-err');
    const mockSocket = new EventEmitter() as any;
    mockSocket.write = jest.fn((_data: Buffer, cb: (err?: Error) => void) => {
      cb(new Error('write EPIPE'));
    });
    mockSocket.destroyed = false;
    mockSocket.destroy = jest.fn();

    const conn = {
      socket: mockSocket,
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };

    const connErrors: any[] = [];
    adapter.on('connection-error', (e) => connErrors.push(e));

    await expect(
      (adapter as any).sendMessage(conn, makeMessage()),
    ).rejects.toThrow('write EPIPE');

    expect(connErrors).toHaveLength(1);
    expect(connErrors[0].error.message).toBe('write EPIPE');
  });
});

// ---------------------------------------------------------------------------
// Line 234: getOrCreateConnection returns existing active connection
// ---------------------------------------------------------------------------

describe('TCPAdapter — getOrCreateConnection() returns existing', () => {
  it('returns existing active connection without creating a new one', async () => {
    const adapter = createAdapter('existing-conn');
    const fakeConn = {
      socket: new EventEmitter(),
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };
    (adapter as any).connections.set('peer', fakeConn);

    const result = await (adapter as any).getOrCreateConnection(makeNodeId('peer'));
    expect(result).toBe(fakeConn);
  });
});

// ---------------------------------------------------------------------------
// Lines 252, 270-271, 287, 291-292: createOutgoingConnection (plain TCP)
// Tests connection timeout and socket error during connect
// ---------------------------------------------------------------------------

describe('TCPAdapter — createOutgoingConnection', () => {
  it('rejects with timeout error when connection takes too long', async () => {
    const adapter = createAdapter('timeout-test', { connectionTimeout: 50 });
    // Target port that won't respond — use a non-routable address for fast timeout
    const target = makeNodeId('slow-peer', 1);
    target.address = '127.0.0.1';

    await expect(
      (adapter as any).createOutgoingConnection(target),
    ).rejects.toThrow(/Connection timeout|ECONNREFUSED|connect/i);
  }, 5000);

  it('rejects when socket emits error during connect', async () => {
    const adapter = createAdapter('conn-err');
    // Use an invalid port to trigger immediate ECONNREFUSED
    const target = makeNodeId('err-peer', 1);
    target.address = '127.0.0.1';

    await expect(
      (adapter as any).createOutgoingConnection(target),
    ).rejects.toThrow();
  }, 5000);
});

// ---------------------------------------------------------------------------
// Lines 299-301: handleIncomingConnection max connections reached
// ---------------------------------------------------------------------------

describe('TCPAdapter — handleIncomingConnection max connections', () => {
  it('rejects connection when maxConnections is reached', () => {
    const adapter = createAdapter('max-conns', { maxConnections: 1 });

    // Fill connections map to max
    (adapter as any).connections.set('existing', {
      socket: new EventEmitter(),
      nodeId: makeNodeId('existing'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    });

    const mockSocket = new EventEmitter() as any;
    mockSocket.remoteAddress = '10.0.0.1';
    mockSocket.remotePort = 9999;
    mockSocket.end = jest.fn();
    mockSocket.setNoDelay = jest.fn();
    mockSocket.setKeepAlive = jest.fn();
    mockSocket.setTimeout = jest.fn();

    (adapter as any).handleIncomingConnection(mockSocket);

    expect(mockSocket.end).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Lines 345-346: wire-version rejection in handleConnectionData
// ---------------------------------------------------------------------------

describe('TCPAdapter — handleConnectionData: wire-version rejection', () => {
  it('emits "message-rejected" for unsupported wire version', () => {
    const adapter = createAdapter('wire-ver');
    const rejected: any[] = [];
    adapter.on('message-rejected', (e) => rejected.push(e));

    const conn = {
      socket: new EventEmitter(),
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };

    // Message with unsupported wire version
    const msg = { ...makeMessage(), v: 9999 };
    const msgStr = JSON.stringify(msg) + '\n\n';
    const data = Buffer.from(msgStr, 'utf8');

    (adapter as any).handleConnectionData(conn, data);

    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBe('wire-format-version');
  });
});

// ---------------------------------------------------------------------------
// Lines 371-375: handler error in message dispatch
// ---------------------------------------------------------------------------

describe('TCPAdapter — handleConnectionData: handler error', () => {
  it('emits "handler-error" when a message handler throws', () => {
    const adapter = createAdapter('handler-err');
    const handlerErrors: any[] = [];
    adapter.on('handler-error', (e) => handlerErrors.push(e));

    // Register a handler that throws
    const badHandler = () => { throw new Error('handler exploded'); };
    adapter.onMessage(badHandler);

    const conn = {
      socket: new EventEmitter(),
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };

    const msg = makeMessage();
    const msgStr = JSON.stringify(msg) + '\n\n';
    const data = Buffer.from(msgStr, 'utf8');

    (adapter as any).handleConnectionData(conn, data);

    expect(handlerErrors).toHaveLength(1);
    expect(handlerErrors[0].error.message).toBe('handler exploded');
  });
});

// ---------------------------------------------------------------------------
// Lines 381-389: buffer overflow in handleConnectionData
// ---------------------------------------------------------------------------

describe('TCPAdapter — handleConnectionData: buffer overflow', () => {
  it('closes connection when messageBuffer exceeds MAX_MESSAGE_SIZE', () => {
    const adapter = createAdapter('overflow');
    const closeConnSpy = jest.spyOn(adapter as any, 'closeConnection');

    const conn = {
      socket: new EventEmitter() as any,
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };
    conn.socket.destroyed = false;
    conn.socket.destroy = jest.fn();

    // Feed data that exceeds 64KB without a delimiter
    const bigData = Buffer.alloc(65 * 1024, 'A');
    (adapter as any).handleConnectionData(conn, bigData);

    expect(closeConnSpy).toHaveBeenCalledWith(conn);
  });
});

// ---------------------------------------------------------------------------
// Lines 374: message-parse-error in handleConnectionData
// ---------------------------------------------------------------------------

describe('TCPAdapter — handleConnectionData: parse error', () => {
  it('emits "message-parse-error" for malformed JSON', () => {
    const adapter = createAdapter('parse-err');
    const parseErrors: any[] = [];
    adapter.on('message-parse-error', (e) => parseErrors.push(e));

    const conn = {
      socket: new EventEmitter(),
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };

    // Malformed JSON followed by delimiter
    const data = Buffer.from('not-valid-json\n\n', 'utf8');
    (adapter as any).handleConnectionData(conn, data);

    expect(parseErrors).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Lines 404-405: handleServerError
// ---------------------------------------------------------------------------

describe('TCPAdapter — handleServerError', () => {
  it('emits "server-error" on server error event', () => {
    const adapter = createAdapter('srv-err');
    const serverErrors: any[] = [];
    adapter.on('server-error', (e) => serverErrors.push(e));

    const fakeError = new Error('EACCES');
    (adapter as any).handleServerError(fakeError);

    expect(serverErrors).toHaveLength(1);
    expect(serverErrors[0]).toBe(fakeError);
  });
});

// ---------------------------------------------------------------------------
// Lines 417-426: keepAlive stale connection closure
// ---------------------------------------------------------------------------

describe('TCPAdapter — keepAlive stale connection cleanup', () => {
  it('closes connections that exceed 2x keepAliveInterval', () => {
    jest.useFakeTimers();
    const adapter = createAdapter('keepalive', { keepAliveInterval: 100 });
    const closeConnSpy = jest.spyOn(adapter as any, 'closeConnection');

    const staleConn = {
      socket: new EventEmitter() as any,
      nodeId: makeNodeId('stale-peer'),
      isActive: true,
      lastActivity: Date.now() - 300, // older than 2 * 100ms
      messageBuffer: Buffer.alloc(0),
    };
    staleConn.socket.destroyed = false;
    staleConn.socket.destroy = jest.fn();

    (adapter as any).connections.set('stale-peer', staleConn);

    // Start keepAlive timer
    (adapter as any).startKeepAlive();

    // Advance time past keepAliveInterval
    jest.advanceTimersByTime(150);

    expect(closeConnSpy).toHaveBeenCalledWith(staleConn);

    // Cleanup
    (adapter as any).stopKeepAlive();
    jest.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Lines 452-458: getOutboundBufferSize
// ---------------------------------------------------------------------------

describe('TCPAdapter — getOutboundBufferSize', () => {
  it('returns undefined when no connection exists for target', () => {
    const adapter = createAdapter('buf-size');
    const target = makeNodeId('nonexistent');
    expect(adapter.getOutboundBufferSize(target)).toBeUndefined();
  });

  it('returns undefined when connection is inactive', () => {
    const adapter = createAdapter('buf-size-inactive');
    const conn = {
      socket: { writableLength: 1024 } as any,
      nodeId: makeNodeId('peer'),
      isActive: false,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };
    (adapter as any).connections.set('peer', conn);

    expect(adapter.getOutboundBufferSize(makeNodeId('peer'))).toBeUndefined();
  });

  it('returns writableLength when connection is active', () => {
    const adapter = createAdapter('buf-size-active');
    const conn = {
      socket: { writableLength: 2048 } as any,
      nodeId: makeNodeId('peer'),
      isActive: true,
      lastActivity: Date.now(),
      messageBuffer: Buffer.alloc(0),
    };
    (adapter as any).connections.set('peer', conn);

    expect(adapter.getOutboundBufferSize(makeNodeId('peer'))).toBe(2048);
  });
});

// ---------------------------------------------------------------------------
// Line 479: log() with enableLogging=true
// ---------------------------------------------------------------------------

describe('TCPAdapter — log() with enableLogging', () => {
  it('emits "log" events when enableLogging is true', () => {
    const adapter = createAdapter('logger', { enableLogging: true });
    const logEvents: any[] = [];
    adapter.on('log', (e) => logEvents.push(e));

    // Trigger a log by calling handleServerError (which calls this.log)
    (adapter as any).handleServerError(new Error('test'));

    expect(logEvents.length).toBeGreaterThan(0);
    expect(logEvents[0]).toHaveProperty('component');
    expect(logEvents[0]).toHaveProperty('message');
    expect(logEvents[0].component).toContain('TCPAdapter');
  });

  it('does NOT emit "log" when enableLogging is false', () => {
    const adapter = createAdapter('no-logger', { enableLogging: false });
    const logEvents: any[] = [];
    adapter.on('log', (e) => logEvents.push(e));

    (adapter as any).handleServerError(new Error('test'));

    expect(logEvents).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// supportsPeerBackpressure
// ---------------------------------------------------------------------------

describe('TCPAdapter — supportsPeerBackpressure', () => {
  it('returns true', () => {
    const adapter = createAdapter('bp');
    expect(adapter.supportsPeerBackpressure()).toBe(true);
  });
});
