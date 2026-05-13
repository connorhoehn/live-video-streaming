import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { mkdirSync, rmSync } from 'fs';
import { DurableQueueManager } from '../../../../src/gateway/queue/DurableQueueManager';
import { QueueMessage } from '../../../../src/gateway/queue/types';

describe('DurableQueueManager', () => {
  let testDir: string;

  beforeEach(() => {
    jest.useFakeTimers();
    testDir = join(tmpdir(), `durable-queue-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(async () => {
    jest.useRealTimers();
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('initialization', () => {
    it('initializes without persistence', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();
      await manager.close();
    });

    it('initializes with persistence enabled', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager.initialize();
      await manager.close();
    });

    it('is idempotent — multiple initialize calls are safe', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();
      await manager.initialize();
      await manager.initialize();
      await manager.close();
    });
  });

  describe('enqueue', () => {
    it('enqueues a message and returns message ID', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const messageId = await manager.enqueue('q1', { foo: 'bar' });
      expect(messageId).toMatch(/^qmsg-/);

      const stats = manager.getQueueStats('q1');
      expect(stats.pending).toBe(1);
      expect(stats.totalEnqueued).toBe(1);

      await manager.close();
    });

    it('emits message-enqueued event', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const listener = jest.fn();
      manager.on('message-enqueued', listener);

      await manager.enqueue('q1', { test: 'data' });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          queue: 'q1',
          payload: { test: 'data' },
          status: 'pending',
        }),
      );

      await manager.close();
    });

    it('persists to WAL when persistence is enabled', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager.initialize();

      await manager.enqueue('q1', { foo: 'bar' });
      await manager.close();

      // Restart and verify replay
      const manager2 = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager2.initialize();

      const stats = manager2.getQueueStats('q1');
      expect(stats.pending).toBe(1);
      expect(stats.totalEnqueued).toBe(1);

      await manager2.close();
    });
  });

  describe('consume', () => {
    it('registers a consumer and returns consumer ID', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        pollInterval: 50,
      });
      await manager.initialize();

      const handler = jest.fn();
      const consumerId = manager.consume('q1', handler);
      expect(consumerId).toMatch(/^consumer-/);

      const stats = manager.getQueueStats('q1');
      expect(stats.consumerCount).toBe(1);

      await manager.close();
    });

    it('dispatches message to consumer immediately on enqueue', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        pollInterval: 50,
      });
      await manager.initialize();

      const handler = jest.fn().mockResolvedValue(undefined);
      manager.consume('q1', handler);

      await manager.enqueue('q1', { data: 'test' });

      // Allow microtask queue to flush
      await Promise.resolve();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          queue: 'q1',
          payload: { data: 'test' },
          status: 'processing',
        }),
      );

      await manager.close();
    });

    it('dispatches messages to multiple consumers in round-robin', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        pollInterval: 50,
      });
      await manager.initialize();

      const handler1 = jest.fn().mockResolvedValue(undefined);
      const handler2 = jest.fn().mockResolvedValue(undefined);

      manager.consume('q1', handler1);
      manager.consume('q1', handler2);

      await manager.enqueue('q1', { id: 1 });
      await manager.enqueue('q1', { id: 2 });
      await manager.enqueue('q1', { id: 3 });

      await Promise.resolve();

      expect(handler1).toHaveBeenCalledTimes(2);
      expect(handler2).toHaveBeenCalledTimes(1);

      await manager.close();
    });

    it('starts poll timer when first consumer registers', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        pollInterval: 100,
      });
      await manager.initialize();

      const handler = jest.fn().mockResolvedValue(undefined);
      manager.consume('q1', handler);

      // Enqueue but don't trigger immediate dispatch
      await manager.enqueue('q1', { data: 'test' });
      await Promise.resolve();

      // Poll timer should fire after 100ms
      await jest.advanceTimersByTimeAsync(100);
      await Promise.resolve();

      expect(handler).toHaveBeenCalled();

      await manager.close();
    });
  });

  describe('removeConsumer', () => {
    it('removes a registered consumer', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const handler = jest.fn();
      const consumerId = manager.consume('q1', handler);

      expect(manager.getQueueStats('q1').consumerCount).toBe(1);

      const removed = manager.removeConsumer(consumerId);
      expect(removed).toBe(true);
      expect(manager.getQueueStats('q1').consumerCount).toBe(0);

      await manager.close();
    });

    it('returns false for unknown consumer ID', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const removed = manager.removeConsumer('unknown-id');
      expect(removed).toBe(false);

      await manager.close();
    });

    it('stops poll timer when last consumer is removed', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        pollInterval: 50,
      });
      await manager.initialize();

      const handler = jest.fn();
      const consumerId = manager.consume('q1', handler);
      manager.removeConsumer(consumerId);

      // Enqueue after consumer removed
      await manager.enqueue('q1', { data: 'orphan' });

      // Advance timers — handler should NOT be called
      await jest.advanceTimersByTimeAsync(200);
      await Promise.resolve();

      expect(handler).not.toHaveBeenCalled();

      await manager.close();
    });
  });

  describe('ack', () => {
    it('acknowledges a processing message', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      let capturedMessage: QueueMessage | null = null;
      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        capturedMessage = msg;
        await manager.ack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'test' });
      await Promise.resolve();

      expect(capturedMessage).not.toBeNull();

      const stats = manager.getQueueStats('q1');
      expect(stats.processing).toBe(0);
      expect(stats.completed).toBe(1);
      expect(stats.totalAcked).toBe(1);

      await manager.close();
    });

    it('emits message-acked event', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const ackedListener = jest.fn();
      manager.on('message-acked', ackedListener);

      let messageId: string | null = null;
      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        messageId = msg.id;
        await manager.ack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'test' });
      await Promise.resolve();

      expect(ackedListener).toHaveBeenCalledTimes(1);
      expect(ackedListener).toHaveBeenCalledWith(
        expect.objectContaining({
          id: messageId,
          status: 'completed',
        }),
      );

      await manager.close();
    });

    it('is a no-op for unknown message ID', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      await expect(manager.ack('nonexistent-id')).resolves.not.toThrow();

      await manager.close();
    });
  });

  describe('nack', () => {
    it('requeues message after nack with visibility delay', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        visibilityTimeout: 1000,
        pollInterval: 50,
      });
      await manager.initialize();

      let callCount = 0;
      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        callCount++;
        if (callCount === 1) {
          await manager.nack(msg.id);
        } else {
          await manager.ack(msg.id);
        }
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'retry-me' });
      await Promise.resolve();

      expect(handler).toHaveBeenCalledTimes(1);

      const stats = manager.getQueueStats('q1');
      expect(stats.pending).toBe(1);
      expect(stats.processing).toBe(0);
      expect(stats.totalNacked).toBe(1);

      // Message is not visible yet
      await jest.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(1);

      // After visibility timeout, message becomes visible
      await jest.advanceTimersByTimeAsync(600);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(2);

      await manager.close();
    });

    it('moves message to dead letter after max attempts', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        defaultMaxAttempts: 2,
        visibilityTimeout: 100,
        pollInterval: 50,
      });
      await manager.initialize();

      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        await manager.nack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'fail-me' });
      await Promise.resolve();

      // First attempt
      expect(handler).toHaveBeenCalledTimes(1);

      // Second attempt after visibility timeout
      await jest.advanceTimersByTimeAsync(150);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(2);

      // Should be in dead letter now
      const stats = manager.getQueueStats('q1');
      expect(stats.pending).toBe(0);
      expect(stats.processing).toBe(0);
      expect(stats.deadLetter).toBe(1);

      const deadLetters = manager.getDeadLetterMessages('q1');
      expect(deadLetters).toHaveLength(1);
      expect(deadLetters[0]).toMatchObject({
        queue: 'q1',
        payload: { data: 'fail-me' },
        status: 'dead-letter',
        attempts: 2,
      });

      await manager.close();
    });

    it('emits message-nacked event on requeue', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const nackedListener = jest.fn();
      manager.on('message-nacked', nackedListener);

      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        await manager.nack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'test' });
      await Promise.resolve();

      expect(nackedListener).toHaveBeenCalledTimes(1);
      expect(nackedListener).toHaveBeenCalledWith(
        expect.objectContaining({
          queue: 'q1',
          status: 'pending',
          attempts: 1,
        }),
      );

      await manager.close();
    });

    it('emits message-dead-lettered event on max attempts', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        defaultMaxAttempts: 1,
      });
      await manager.initialize();

      const deadLetterListener = jest.fn();
      manager.on('message-dead-lettered', deadLetterListener);

      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        await manager.nack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'test' });
      await Promise.resolve();

      expect(deadLetterListener).toHaveBeenCalledTimes(1);
      expect(deadLetterListener).toHaveBeenCalledWith(
        expect.objectContaining({
          queue: 'q1',
          status: 'dead-letter',
          attempts: 1,
        }),
      );

      await manager.close();
    });

    it('is a no-op for unknown message ID', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      await expect(manager.nack('nonexistent-id')).resolves.not.toThrow();

      await manager.close();
    });
  });

  describe('visibility timeout', () => {
    it('auto-nacks message if handler does not ack/nack within timeout', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        visibilityTimeout: 200,
        pollInterval: 50,
        defaultMaxAttempts: 2,
      });
      await manager.initialize();

      let callCount = 0;
      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        callCount++;
        if (callCount === 2) {
          await manager.ack(msg.id);
        }
        // On first call, don't ack — let visibility timeout fire
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'timeout-test' });
      await Promise.resolve();

      expect(handler).toHaveBeenCalledTimes(1);

      // Advance past visibility timeout to trigger auto-nack
      await jest.advanceTimersByTimeAsync(250);
      await Promise.resolve();

      // Message is requeued with visibility delay — advance past it
      await jest.advanceTimersByTimeAsync(250);
      await Promise.resolve();

      // Poll timer fires and dispatches the message again
      await jest.advanceTimersByTimeAsync(100);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(2);

      await manager.close();
    });
  });

  describe('handler error handling', () => {
    it('auto-nacks message when handler throws', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: false,
        visibilityTimeout: 100,
        pollInterval: 50,
        defaultMaxAttempts: 2,
      });
      await manager.initialize();

      let callCount = 0;
      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        callCount++;
        if (callCount === 1) {
          throw new Error('Handler failure');
        }
        await manager.ack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'error-test' });
      await Promise.resolve();

      expect(handler).toHaveBeenCalledTimes(1);

      // Message should be requeued after visibility timeout
      await jest.advanceTimersByTimeAsync(150);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(2);

      const stats = manager.getQueueStats('q1');
      expect(stats.completed).toBe(1);
      expect(stats.totalNacked).toBe(1);

      await manager.close();
    });
  });

  describe('WAL recovery', () => {
    it('restores pending messages on restart', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager.initialize();

      await manager.enqueue('q1', { data: 'msg1' });
      await manager.enqueue('q1', { data: 'msg2' });
      await manager.close();

      const manager2 = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager2.initialize();

      const stats = manager2.getQueueStats('q1');
      expect(stats.pending).toBe(2);
      expect(stats.totalEnqueued).toBe(2);

      await manager2.close();
    });

    it('does not restore acked messages on restart', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager.initialize();

      let messageId: string | null = null;
      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        messageId = msg.id;
        await manager.ack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'acked-msg' });
      await Promise.resolve();

      expect(messageId).not.toBeNull();

      await manager.close();

      const manager2 = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager2.initialize();

      const stats = manager2.getQueueStats('q1');
      expect(stats.pending).toBe(0);
      expect(stats.completed).toBe(1);
      expect(stats.totalAcked).toBe(1);

      await manager2.close();
    });

    it('restores dead-lettered messages on restart', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
        defaultMaxAttempts: 1,
      });
      await manager.initialize();

      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        await manager.nack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: 'dead-msg' });
      await Promise.resolve();

      await manager.close();

      const manager2 = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager2.initialize();

      const stats = manager2.getQueueStats('q1');
      expect(stats.deadLetter).toBe(1);

      const deadLetters = manager2.getDeadLetterMessages('q1');
      expect(deadLetters).toHaveLength(1);
      expect(deadLetters[0].status).toBe('dead-letter');
      expect(deadLetters[0].attempts).toBe(1);

      await manager2.close();
    });
  });

  describe('queue stats', () => {
    it('tracks pending/processing/completed counts', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      const handler = jest.fn().mockImplementation(async (msg: QueueMessage) => {
        await manager.ack(msg.id);
      });

      manager.consume('q1', handler);
      await manager.enqueue('q1', { data: '1' });
      await manager.enqueue('q1', { data: '2' });
      await Promise.resolve();

      const stats = manager.getQueueStats('q1');
      expect(stats.totalEnqueued).toBe(2);
      expect(stats.completed).toBe(2);
      expect(stats.totalAcked).toBe(2);

      await manager.close();
    });
  });

  describe('getAllQueues', () => {
    it('returns all queue names', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      await manager.enqueue('q1', { data: '1' });
      await manager.enqueue('q2', { data: '2' });
      manager.consume('q3', jest.fn());

      const queues = manager.getAllQueues();
      expect(queues).toContain('q1');
      expect(queues).toContain('q2');
      expect(queues).toContain('q3');

      await manager.close();
    });
  });

  describe('purgeQueue', () => {
    it('removes all pending messages from a queue', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      await manager.enqueue('q1', { data: '1' });
      await manager.enqueue('q1', { data: '2' });

      let stats = manager.getQueueStats('q1');
      expect(stats.pending).toBe(2);

      await manager.purgeQueue('q1');

      stats = manager.getQueueStats('q1');
      expect(stats.pending).toBe(0);

      await manager.close();
    });

    it('is a no-op for non-existent queue', async () => {
      const manager = new DurableQueueManager('node-1', { enablePersistence: false });
      await manager.initialize();

      await expect(manager.purgeQueue('nonexistent')).resolves.not.toThrow();

      await manager.close();
    });
  });

  describe('close', () => {
    it('stops all timers and closes WAL', async () => {
      const manager = new DurableQueueManager('node-1', {
        enablePersistence: true,
        walDir: testDir,
      });
      await manager.initialize();

      manager.consume('q1', jest.fn());
      await manager.enqueue('q1', { data: 'test' });

      await manager.close();

      // Verify no timers are running
      await jest.advanceTimersByTimeAsync(1000);
      await Promise.resolve();

      // Should not throw
      expect(true).toBe(true);
    });
  });
});
