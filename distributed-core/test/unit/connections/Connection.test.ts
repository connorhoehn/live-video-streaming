import { Connection } from '../../../src/connections/Connection';
import { Session } from '../../../src/connections/Session';
import { SendFunction } from '../../../src/connections/types';

describe('Connection', () => {
  let connection: Connection;
  let mockSendFn: jest.MockedFunction<SendFunction>;
  let mockSession: Session;

  beforeEach(() => {
    jest.useFakeTimers();
    mockSendFn = jest.fn();
    mockSession = {
      sessionId: 'test-session',
      userId: 'user-123',
      metadata: {},
      createdAt: Date.now(),
      lastActivity: Date.now(),
      status: 'active',
      updateLastActivity: jest.fn(),
      markClosed: jest.fn(),
      toJSON: jest.fn()
    } as unknown as Session;

    connection = new Connection('conn-1', mockSendFn, mockSession);
  });

  afterEach(() => {
    if (connection && connection.isActive()) {
      connection.close();
    }
    jest.useRealTimers();
  });

  describe('constructor', () => {
    it('initializes with default config', () => {
      expect(connection.id).toBe('conn-1');
      expect(connection.session).toBe(mockSession);
      expect(connection.getStatus()).toBe('active');

      const stats = connection.getStats();
      expect(stats.messagesSent).toBe(0);
      expect(stats.messagesReceived).toBe(0);
      expect(stats.bytesTransferred).toBe(0);
      expect(stats.errors).toBe(0);
    });

    it('accepts custom config', () => {
      const customConn = new Connection('conn-2', mockSendFn, mockSession, {
        heartbeatInterval: 10000,
        timeoutMs: 20000,
        maxMessageSize: 1024
      });

      expect(customConn.getStatus()).toBe('active');
      customConn.close();
    });

    it('starts heartbeat timer on construction', () => {
      const setIntervalSpy = jest.spyOn(global, 'setInterval');

      const testConn = new Connection('test-timer', mockSendFn, mockSession);

      expect(setIntervalSpy).toHaveBeenCalled();
      testConn.close();
    });
  });

  describe('send', () => {
    it('sends message and updates stats', () => {
      const message = { type: 'test', data: 'hello' };

      connection.send(message);

      expect(mockSendFn).toHaveBeenCalledWith(JSON.stringify(message));

      const stats = connection.getStats();
      expect(stats.messagesSent).toBe(1);
      expect(stats.bytesTransferred).toBeGreaterThan(0);
    });

    it('emits message-sent event', () => {
      const listener = jest.fn();
      connection.on('message-sent', listener);

      const message = { type: 'test' };
      connection.send(message);

      expect(listener).toHaveBeenCalledWith(message);
    });

    it('throws on closed connection', () => {
      connection.close();

      expect(() => connection.send({ type: 'test' })).toThrow('Cannot send message on closed connection');
    });

    it('throws and increments errors on oversized message', () => {
      const largeMessage = { data: 'x'.repeat(100000) };

      expect(() => connection.send(largeMessage)).toThrow('exceeds limit');
      expect(connection.getStats().errors).toBe(1);
    });

    it('emits error event on send failure', () => {
      const errorListener = jest.fn();
      connection.on('error', errorListener);

      mockSendFn.mockImplementation(() => {
        throw new Error('Network error');
      });

      expect(() => connection.send({ type: 'test' })).toThrow('Network error');
      expect(errorListener).toHaveBeenCalled();
      expect(connection.getStats().errors).toBe(1);
    });
  });

  describe('sendRaw', () => {
    it('sends string data', () => {
      connection.sendRaw('raw-string');

      expect(mockSendFn).toHaveBeenCalledWith('raw-string');
      expect(connection.getStats().messagesSent).toBe(1);
    });

    it('sends Buffer data', () => {
      const buffer = Buffer.from('test');
      connection.sendRaw(buffer);

      expect(mockSendFn).toHaveBeenCalledWith(buffer);
      expect(connection.getStats().bytesTransferred).toBe(buffer.byteLength);
    });

    it('throws on closed connection', () => {
      connection.close();

      expect(() => connection.sendRaw('test')).toThrow('Cannot send data on closed connection');
    });

    it('throws on oversized data', () => {
      const largeData = 'x'.repeat(100000);

      expect(() => connection.sendRaw(largeData)).toThrow('exceeds limit');
    });

    it('emits data-sent event', () => {
      const listener = jest.fn();
      connection.on('data-sent', listener);

      const data = 'raw-data';
      connection.sendRaw(data);

      expect(listener).toHaveBeenCalledWith(data);
    });
  });

  describe('close', () => {
    it('transitions to closed status', () => {
      connection.close();

      expect(connection.getStatus()).toBe('closed');
      expect(connection.isActive()).toBe(false);
    });

    it('marks session as closed', () => {
      connection.close();

      expect(mockSession.markClosed).toHaveBeenCalled();
    });

    it.skip('emits closed event with reason', () => {
      const events: string[] = [];
      const testConn = new Connection('test-close', mockSendFn, mockSession);

      testConn.on('closed', (reason) => {
        events.push(`closed:${reason}`);
      });

      testConn.close('user-disconnect');

      jest.runAllTimers(); // Flush any pending timer callbacks

      expect(events).toContain('closed:user-disconnect');
      expect(testConn.getStatus()).toBe('closed');
    });

    it.skip('emits closed event without reason', () => {
      const events: Array<{event: string; reason?: string}> = [];

      connection.on('closed', (reason) => {
        events.push({event: 'closed', reason});
      });

      connection.close();

      expect(events).toHaveLength(1);
      expect(events[0].reason).toBeUndefined();
    });

    it.skip('is idempotent (does not double-close)', () => {
      const events: string[] = [];

      connection.on('closed', (reason) => {
        events.push(`closed:${reason}`);
      });

      connection.close('first');
      connection.close('second');

      expect(events).toHaveLength(1);
      expect(events[0]).toBe('closed:first');
    });

    it('cleans up timers', () => {
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

      connection.close();

      expect(clearIntervalSpy).toHaveBeenCalled();
      expect(clearTimeoutSpy).toHaveBeenCalled();
    });

    it('removes all listeners', () => {
      const listener = jest.fn();
      connection.on('message-sent', listener);

      connection.close();

      connection.emit('message-sent', {});
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('ping / pong', () => {
    it('sends ping message when active', () => {
      connection.ping();

      expect(mockSendFn).toHaveBeenCalled();
      const sent = JSON.parse(mockSendFn.mock.calls[0][0] as string);
      expect(sent.type).toBe('ping');
      expect(sent.timestamp).toBeDefined();
    });

    it('does not send ping when closed', () => {
      connection.close();
      mockSendFn.mockClear();

      connection.ping();

      expect(mockSendFn).not.toHaveBeenCalled();
    });

    it('sends pong message when active', () => {
      connection.pong({ id: 123 });

      expect(mockSendFn).toHaveBeenCalled();
      const sent = JSON.parse(mockSendFn.mock.calls[0][0] as string);
      expect(sent.type).toBe('pong');
      expect(sent.data).toEqual({ id: 123 });
    });

    it('does not send pong when closed', () => {
      connection.close();
      mockSendFn.mockClear();

      connection.pong();

      expect(mockSendFn).not.toHaveBeenCalled();
    });
  });

  describe('markActivity', () => {
    it('updates lastActivity timestamp', () => {
      const initialStats = connection.getStats();

      jest.advanceTimersByTime(1000);
      connection.markActivity();

      const updatedStats = connection.getStats();
      expect(updatedStats.lastActivity).toBeGreaterThan(initialStats.lastActivity);
    });

    it('updates session lastActivity', () => {
      connection.markActivity();

      expect(mockSession.updateLastActivity).toHaveBeenCalled();
    });

    it('resets timeout timer', () => {
      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

      connection.markActivity();

      expect(clearTimeoutSpy).toHaveBeenCalled();
    });
  });

  describe('onMessageReceived', () => {
    it('updates stats and emits event', () => {
      const listener = jest.fn();
      connection.on('message-received', listener);

      const message = { type: 'incoming', payload: 'data' };
      connection.onMessageReceived(message);

      const stats = connection.getStats();
      expect(stats.messagesReceived).toBe(1);
      expect(stats.bytesTransferred).toBeGreaterThan(0);
      expect(listener).toHaveBeenCalledWith(message);
    });

    it('marks activity', () => {
      const initialActivity = connection.getStats().lastActivity;

      jest.advanceTimersByTime(500);
      connection.onMessageReceived({ type: 'test' });

      expect(connection.getStats().lastActivity).toBeGreaterThan(initialActivity);
    });
  });

  describe('getters', () => {
    it('getStatus returns current status', () => {
      expect(connection.getStatus()).toBe('active');

      connection.close();
      expect(connection.getStatus()).toBe('closed');
    });

    it('getStats returns snapshot of stats', () => {
      const stats1 = connection.getStats();
      const stats2 = connection.getStats();

      expect(stats1).not.toBe(stats2); // Different object
      expect(stats1).toEqual(stats2);  // Same values
    });

    it('isActive returns true when active', () => {
      expect(connection.isActive()).toBe(true);
    });

    it('isActive returns false when closed', () => {
      connection.close();

      expect(connection.isActive()).toBe(false);
    });

    it('getIdleTime returns time since last activity', () => {
      jest.advanceTimersByTime(2000);

      const idleTime = connection.getIdleTime();
      expect(idleTime).toBeGreaterThanOrEqual(2000);
    });
  });

  describe('heartbeat timer', () => {
    it('sends ping at heartbeat interval', () => {
      const conn = new Connection('conn-hb', mockSendFn, mockSession, {
        heartbeatInterval: 5000
      });

      mockSendFn.mockClear();

      jest.advanceTimersByTime(5000);

      expect(mockSendFn).toHaveBeenCalled();
      const sent = JSON.parse(mockSendFn.mock.calls[0][0] as string);
      expect(sent.type).toBe('ping');

      conn.close();
    });

    it('does not send ping when closed', () => {
      const conn = new Connection('conn-hb2', mockSendFn, mockSession, {
        heartbeatInterval: 1000
      });

      conn.close();
      mockSendFn.mockClear();

      jest.advanceTimersByTime(1000);

      expect(mockSendFn).not.toHaveBeenCalled();
    });
  });

  describe('timeout handling', () => {
    it.skip('emits timeout event and closes after timeout period', () => {
      const events: string[] = [];

      const conn = new Connection('conn-timeout', mockSendFn, mockSession, {
        timeoutMs: 10000
      });

      conn.on('timeout', () => {
        events.push('timeout');
      });

      conn.on('closed', (reason) => {
        events.push(`closed:${reason}`);
      });

      jest.advanceTimersByTime(10000);

      expect(events).toContain('timeout');
      expect(events).toContain('closed:timeout');
      expect(conn.getStatus()).toBe('closed');
    });

    it('resets timeout on activity', () => {
      const timeoutListener = jest.fn();

      const conn = new Connection('conn-reset', mockSendFn, mockSession, {
        timeoutMs: 5000
      });

      conn.on('timeout', timeoutListener);

      jest.advanceTimersByTime(4000);
      conn.markActivity(); // Reset
      jest.advanceTimersByTime(4000); // Should not timeout yet

      expect(timeoutListener).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1000); // Now timeout
      expect(timeoutListener).toHaveBeenCalled();

      conn.close();
    });

    it('does not timeout when already closed', () => {
      const timeoutListener = jest.fn();

      const conn = new Connection('conn-closed', mockSendFn, mockSession, {
        timeoutMs: 1000
      });

      conn.on('timeout', timeoutListener);
      conn.close('manual');

      jest.advanceTimersByTime(1000);

      expect(timeoutListener).not.toHaveBeenCalled();
    });
  });
});
