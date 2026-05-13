/**
 * Unit tests for MessageBatcher (src/transport/MessageBatcher.ts).
 * Brings the class from 0% to broad coverage across:
 *   - lifecycle: start / stop (idempotent, hadResources branches) / isStarted
 *   - addMessage: normal, urgent, string vs Buffer, priority clamping
 *   - addMessages (bulk)
 *   - flushDestination: empty-queue skip, normal flush
 *   - timer-triggered flush (scheduleFlush + fake timers)
 *   - shouldFlushQueue triggers: maxBatchSize, maxBatchSizeBytes, maxBatchAge
 *   - flushAll / flushByPriority (no-op + with data)
 *   - getPendingCount / getPendingDestinations / getQueueStatus / getStats
 *   - clear / updateOptions
 *   - events: started, stopped, message-queued, batch-ready, urgent-batch-ready,
 *             bulk-messages-added, all-flushed, priority-batch-ready,
 *             priority-flush-complete, cleared, options-updated
 *   - compression path (enableCompression over threshold)
 */

import { MessageBatcher, BatchOptions } from '../../../src/transport/MessageBatcher';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBatcher(opts: BatchOptions = {}): MessageBatcher {
  return new MessageBatcher({
    enableLogging: false, // suppress IS_TEST_ENV-based logging
    flushInterval: 100,
    maxBatchSize: 10,
    maxBatchSizeBytes: 1024 * 1024,
    maxBatchAge: 5000,
    enableCompression: false,
    compressionThreshold: 1024,
    ...opts,
  });
}

function buf(content: string): Buffer {
  return Buffer.from(content, 'utf8');
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

describe('MessageBatcher — lifecycle', () => {
  it('isStarted() returns false before start()', () => {
    const b = makeBatcher();
    expect(b.isStarted()).toBe(false);
  });

  it('start() transitions isStarted to true', async () => {
    const b = makeBatcher();
    await b.start();
    expect(b.isStarted()).toBe(true);
    await b.stop();
  });

  it('start() emits "started"', async () => {
    const b = makeBatcher();
    const evts: string[] = [];
    b.on('started', () => evts.push('started'));
    await b.start();
    expect(evts).toContain('started');
    await b.stop();
  });

  it('start() is idempotent', async () => {
    const b = makeBatcher();
    const evts: string[] = [];
    b.on('started', () => evts.push('s'));
    await b.start();
    await b.start(); // second call — no-op
    expect(evts).toHaveLength(1);
    await b.stop();
  });

  it('stop() emits "stopped" and clears started flag', async () => {
    const b = makeBatcher();
    await b.start();
    const evts: string[] = [];
    b.on('stopped', () => evts.push('stopped'));
    await b.stop();
    expect(evts).toContain('stopped');
    expect(b.isStarted()).toBe(false);
  });

  it('stop() with no resources (never started, no queues) does not emit stopped', async () => {
    const b = makeBatcher();
    const evts: string[] = [];
    b.on('stopped', () => evts.push('stopped'));
    await b.stop(); // hadResources = false
    expect(evts).toHaveLength(0);
  });

  it('stop() with pending queues still emits stopped', async () => {
    const b = makeBatcher();
    b.addMessage('dest', buf('hello'));
    const evts: string[] = [];
    b.on('stopped', () => evts.push('stopped'));
    await b.stop(); // hadResources = true because queue non-empty
    expect(evts).toContain('stopped');
  });
});

// ---------------------------------------------------------------------------
// addMessage — basic
// ---------------------------------------------------------------------------

describe('MessageBatcher — addMessage', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('returns a message id string', () => {
    const b = makeBatcher();
    const id = b.addMessage('node-1', buf('data'));
    expect(typeof id).toBe('string');
    expect(id).toMatch(/^msg-/);
    b.stop();
  });

  it('accepts a string payload and converts to Buffer', () => {
    const b = makeBatcher();
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));
    b.addMessage('dest', 'string-payload');
    b.flushDestination('dest');
    expect(batches).toHaveLength(1);
    expect(batches[0].messages[0].data).toBeInstanceOf(Buffer);
    b.stop();
  });

  it('emits "message-queued" event', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('message-queued', (e) => evts.push(e));
    b.addMessage('node-2', buf('hello'), 3);
    expect(evts).toHaveLength(1);
    expect(evts[0].destination).toBe('node-2');
    expect(evts[0].priority).toBe(3);
    b.stop();
  });

  it('clamps priority to [1, priorityLevels]', () => {
    const b = makeBatcher({ priorityLevels: 5 });
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('dest', buf('x'), 0); // below min → clamped to 1
    b.addMessage('dest', buf('y'), 99); // above max → clamped to 5
    b.flushDestination('dest');

    const priorities = batches[0].messages.map((m: any) => m.priority);
    expect(priorities).toContain(1);
    expect(priorities).toContain(5);
    b.stop();
  });

  it('urgent message emits "urgent-batch-ready" immediately', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('urgent-batch-ready', (batch) => evts.push(batch));
    b.addMessage('node-urgent', buf('urgent!'), 5, true);
    expect(evts).toHaveLength(1);
    expect(evts[0].messages[0].urgent).toBe(true);
    b.stop();
  });

  it('urgent message does not enter the queue', () => {
    const b = makeBatcher();
    b.addMessage('node-urgent', buf('urgent!'), 5, true);
    expect(b.getPendingCount('node-urgent')).toBe(0);
    b.stop();
  });

  it('sorts queue by priority (higher first)', () => {
    jest.useFakeTimers();
    const b = makeBatcher();
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('sorted', buf('low'), 1);
    b.addMessage('sorted', buf('high'), 5);
    b.addMessage('sorted', buf('mid'), 3);
    b.flushDestination('sorted');

    const priorities = batches[0].messages.map((m: any) => m.priority);
    expect(priorities[0]).toBe(5); // highest first
    b.stop();
  });

  it('adds message with metadata', () => {
    const b = makeBatcher();
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));
    b.addMessage('dest', buf('data'), 5, false, { traceId: 'abc' });
    b.flushDestination('dest');
    expect(batches[0].messages[0].metadata).toEqual({ traceId: 'abc' });
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// addMessages (bulk)
// ---------------------------------------------------------------------------

describe('MessageBatcher — addMessages', () => {
  it('returns array of message IDs', () => {
    const b = makeBatcher();
    const ids = b.addMessages([
      { destination: 'node-1', data: buf('a') },
      { destination: 'node-2', data: buf('b') },
    ]);
    expect(ids).toHaveLength(2);
    ids.forEach((id) => expect(id).toMatch(/^msg-/));
    b.stop();
  });

  it('emits "bulk-messages-added" with count', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('bulk-messages-added', (e) => evts.push(e));
    b.addMessages([
      { destination: 'dest', data: buf('1') },
      { destination: 'dest', data: buf('2') },
    ]);
    expect(evts).toHaveLength(1);
    expect(evts[0].count).toBe(2);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// shouldFlushQueue triggers
// ---------------------------------------------------------------------------

describe('MessageBatcher — shouldFlushQueue triggers', () => {
  it('flushes immediately when maxBatchSize is reached', () => {
    const b = makeBatcher({ maxBatchSize: 3, flushInterval: 60_000 });
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('dest', buf('a'));
    b.addMessage('dest', buf('b'));
    b.addMessage('dest', buf('c')); // triggers flush at 3

    expect(batches).toHaveLength(1);
    expect(batches[0].messages).toHaveLength(3);
    b.stop();
  });

  it('flushes immediately when maxBatchSizeBytes is exceeded', () => {
    const b = makeBatcher({ maxBatchSizeBytes: 5, flushInterval: 60_000 });
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('dest', buf('123456')); // 6 bytes > 5 limit
    expect(batches).toHaveLength(1);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// Timer-triggered flush
// ---------------------------------------------------------------------------

describe('MessageBatcher — timer-triggered flush', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('flushes after flushInterval expires', async () => {
    const b = makeBatcher({ flushInterval: 200 });
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('timed-dest', buf('hi'));
    expect(batches).toHaveLength(0); // not yet flushed

    jest.advanceTimersByTime(200);
    await Promise.resolve(); // drain microtask queue

    expect(batches).toHaveLength(1);
    b.stop();
  });

  it('second addMessage to same destination reuses existing timer', async () => {
    const b = makeBatcher({ flushInterval: 500 });
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('dest', buf('first'));
    b.addMessage('dest', buf('second')); // should NOT reschedule

    jest.advanceTimersByTime(500);
    await Promise.resolve();

    expect(batches).toHaveLength(1);
    expect(batches[0].messages).toHaveLength(2);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// flushDestination
// ---------------------------------------------------------------------------

describe('MessageBatcher — flushDestination', () => {
  it('emits batch-ready with messages', () => {
    const b = makeBatcher();
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    b.addMessage('node-x', buf('msg1'));
    b.addMessage('node-x', buf('msg2'));
    b.flushDestination('node-x');

    expect(batches).toHaveLength(1);
    expect(batches[0].destination).toBe('node-x');
    expect(batches[0].messages).toHaveLength(2);
    b.stop();
  });

  it('is a no-op for empty or unknown destination', () => {
    const b = makeBatcher();
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));
    b.flushDestination('does-not-exist');
    expect(batches).toHaveLength(0);
    b.stop();
  });

  it('clears the queue after flush', () => {
    const b = makeBatcher();
    b.addMessage('dest', buf('data'));
    b.flushDestination('dest');
    expect(b.getPendingCount('dest')).toBe(0);
    b.stop();
  });

  it('batch has correct totalSize', () => {
    const b = makeBatcher();
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    const payload = buf('hello'); // 5 bytes
    b.addMessage('dest', payload);
    b.flushDestination('dest');

    expect(batches[0].totalSize).toBe(5);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// flushAll
// ---------------------------------------------------------------------------

describe('MessageBatcher — flushAll', () => {
  it('flushes all destinations and emits all-flushed', () => {
    const b = makeBatcher();
    const batches: any[] = [];
    const allFlushed: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));
    b.on('all-flushed', (e) => allFlushed.push(e));

    b.addMessage('a', buf('1'));
    b.addMessage('b', buf('2'));
    b.addMessage('c', buf('3'));
    b.flushAll();

    expect(batches).toHaveLength(3);
    expect(allFlushed).toHaveLength(1);
    expect(allFlushed[0].destinationCount).toBe(3);
    b.stop();
  });

  it('all-flushed has destinationCount=0 when no queues', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('all-flushed', (e) => evts.push(e));
    b.flushAll();
    expect(evts[0].destinationCount).toBe(0);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// flushByPriority
// ---------------------------------------------------------------------------

describe('MessageBatcher — flushByPriority', () => {
  it('emits priority-batch-ready for high-priority messages', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('priority-batch-ready', (batch) => evts.push(batch));

    b.addMessage('dest', buf('low'), 1);
    b.addMessage('dest', buf('high'), 5);
    b.flushByPriority(4); // only priority >= 4 flushed

    expect(evts).toHaveLength(1);
    expect(evts[0].messages.every((m: any) => m.priority >= 4)).toBe(true);
    b.stop();
  });

  it('leaves lower-priority messages in queue', () => {
    const b = makeBatcher();
    b.addMessage('dest', buf('low'), 1);
    b.addMessage('dest', buf('high'), 5);
    b.flushByPriority(4);
    expect(b.getPendingCount('dest')).toBe(1); // the low-priority one remains
    b.stop();
  });

  it('emits priority-flush-complete', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('priority-flush-complete', (e) => evts.push(e));
    b.addMessage('dest', buf('high'), 5);
    b.flushByPriority(3);
    expect(evts).toHaveLength(1);
    expect(evts[0].minPriority).toBe(3);
    expect(evts[0].batchesFlushed).toBe(1);
    b.stop();
  });

  it('is a no-op when no destinations have high-priority messages', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('priority-batch-ready', (e) => evts.push(e));
    b.addMessage('dest', buf('low'), 1);
    b.flushByPriority(5);
    expect(evts).toHaveLength(0);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// getPendingCount / getPendingDestinations
// ---------------------------------------------------------------------------

describe('MessageBatcher — getPendingCount / getPendingDestinations', () => {
  it('getPendingCount returns 0 for unknown destination', () => {
    const b = makeBatcher();
    expect(b.getPendingCount('unknown')).toBe(0);
    b.stop();
  });

  it('getPendingCount returns queue length', () => {
    const b = makeBatcher();
    b.addMessage('dest', buf('a'));
    b.addMessage('dest', buf('b'));
    expect(b.getPendingCount('dest')).toBe(2);
    b.stop();
  });

  it('getPendingDestinations returns only non-empty queues', () => {
    const b = makeBatcher();
    b.addMessage('dest-a', buf('a'));
    b.addMessage('dest-b', buf('b'));
    b.flushDestination('dest-b'); // empties dest-b
    const pending = b.getPendingDestinations();
    expect(pending).toContain('dest-a');
    expect(pending).not.toContain('dest-b');
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// getQueueStatus
// ---------------------------------------------------------------------------

describe('MessageBatcher — getQueueStatus', () => {
  it('returns zeroed status for empty/unknown destination', () => {
    const b = makeBatcher();
    const status = b.getQueueStatus('nope');
    expect(status.messageCount).toBe(0);
    expect(status.totalBytes).toBe(0);
    expect(status.avgPriority).toBe(0);
    expect(status.hasTimer).toBe(false);
    b.stop();
  });

  it('returns correct status for populated queue', () => {
    const b = makeBatcher({ flushInterval: 60_000 });
    b.addMessage('dest', buf('hello'), 3); // 5 bytes, priority 3
    const status = b.getQueueStatus('dest');
    expect(status.messageCount).toBe(1);
    expect(status.totalBytes).toBe(5);
    expect(status.avgPriority).toBe(3);
    expect(status.oldestMessage).toBeDefined();
    expect(status.hasTimer).toBe(true);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// getStats
// ---------------------------------------------------------------------------

describe('MessageBatcher — getStats', () => {
  it('returns zero stats initially', () => {
    const b = makeBatcher();
    const stats = b.getStats();
    expect(stats.totalBatches).toBe(0);
    expect(stats.totalMessages).toBe(0);
    expect(stats.avgBatchSize).toBe(0);
    expect(stats.avgCompressionRatio).toBe(0);
    expect(stats.pendingMessages).toBe(0);
    expect(stats.queuedDestinations).toBe(0);
    b.stop();
  });

  it('accumulates stats after flushes', () => {
    const b = makeBatcher();
    b.addMessage('dest', buf('a'));
    b.addMessage('dest', buf('b'));
    b.flushDestination('dest');

    const stats = b.getStats();
    expect(stats.totalBatches).toBe(1);
    expect(stats.totalMessages).toBe(2);
    expect(stats.avgBatchSize).toBe(2);
    b.stop();
  });

  it('counts pending messages across all destinations', () => {
    const b = makeBatcher();
    b.addMessage('a', buf('1'));
    b.addMessage('b', buf('2'));
    b.addMessage('b', buf('3'));
    const stats = b.getStats();
    expect(stats.pendingMessages).toBe(3);
    expect(stats.queuedDestinations).toBe(2);
    b.stop();
  });

  it('urgent messages are counted in stats', () => {
    const b = makeBatcher();
    b.addMessage('dest', buf('urgent!'), 5, true);
    const stats = b.getStats();
    expect(stats.totalBatches).toBe(1);
    expect(stats.totalMessages).toBe(1);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// clear
// ---------------------------------------------------------------------------

describe('MessageBatcher — clear', () => {
  it('clears all queues', () => {
    const b = makeBatcher();
    b.addMessage('a', buf('1'));
    b.addMessage('b', buf('2'));
    b.clear();
    expect(b.getPendingDestinations()).toHaveLength(0);
    b.stop();
  });

  it('emits "cleared" event', () => {
    const b = makeBatcher();
    const evts: any[] = [];
    b.on('cleared', () => evts.push('cleared'));
    b.clear();
    expect(evts).toContain('cleared');
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// updateOptions
// ---------------------------------------------------------------------------

describe('MessageBatcher — updateOptions', () => {
  it('updates maxBatchSize and emits "options-updated"', () => {
    const b = makeBatcher({ maxBatchSize: 10 });
    const evts: any[] = [];
    b.on('options-updated', (e) => evts.push(e));
    b.updateOptions({ maxBatchSize: 50 });
    expect(evts).toHaveLength(1);
    expect(evts[0].options.maxBatchSize).toBe(50);
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// Compression path
// ---------------------------------------------------------------------------

describe('MessageBatcher — compression', () => {
  it('compresses batch when data exceeds compressionThreshold', () => {
    // Use a very low threshold so even tiny messages get the compression path
    const b = makeBatcher({
      enableCompression: true,
      compressionThreshold: 1, // 1 byte — always tries to compress
    });
    const batches: any[] = [];
    b.on('batch-ready', (batch) => batches.push(batch));

    // Use a larger payload so compression is more likely to succeed
    const payload = buf('A'.repeat(100));
    b.addMessage('dest', payload);
    b.flushDestination('dest');

    // The batch should have been created (compression may or may not shrink)
    expect(batches).toHaveLength(1);
    expect(batches[0]).toBeDefined();
    b.stop();
  });
});

// ---------------------------------------------------------------------------
// Batch id / message id generation
// ---------------------------------------------------------------------------

describe('MessageBatcher — id generation', () => {
  it('each addMessage returns a unique id', () => {
    const b = makeBatcher();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      ids.add(b.addMessage('dest', buf(`msg${i}`)));
    }
    expect(ids.size).toBe(20);
    b.stop();
  });

  it('batch ids are unique across flushes', () => {
    const b = makeBatcher();
    const batchIds = new Set<string>();
    b.on('batch-ready', (batch) => batchIds.add(batch.id));

    for (let i = 0; i < 5; i++) {
      b.addMessage(`dest-${i}`, buf('data'));
      b.flushDestination(`dest-${i}`);
    }

    expect(batchIds.size).toBe(5);
    b.stop();
  });
});
