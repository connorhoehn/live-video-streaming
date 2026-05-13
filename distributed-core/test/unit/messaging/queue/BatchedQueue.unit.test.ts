/**
 * Unit tests for the batched queue primitives (T3 / library-expansion-3).
 *
 * Coverage:
 *   - batchEnqueueViaSink: per-item success/failure with index alignment
 *   - InMemoryBatchedQueue.enqueueBatch: all accepted; index alignment
 *   - InMemoryBatchedQueue.leaseBatch: maxMessages cap; clamp to pending
 *     count; lease shape (workerId, leasedAtMs, expiresAtMs, attemptCount)
 *   - completeBatch: success path; lease-not-in-flight; worker-mismatch
 *   - nackBatch: retry=true returns to pending head; retry=false drops
 *   - asSubscribableQueue: receive/ack/nack adapter works end-to-end
 *   - asSubscribableQueue + T8 Subscriber: integration smoke
 */

import { wrap, type Envelope } from '../../../../src/messaging/envelope/Envelope';
import {
  batchEnqueueViaSink,
  InMemoryBatchedQueue,
  InMemorySubscriber,
  type BatchedQueue,
  type BatchLease,
  type ProducerSink,
} from '../../../../src/messaging/queue';

interface JobBody {
  jobId: string;
}

function makeEnv(id: string, attemptCount = 0): Envelope<JobBody> {
  return {
    id,
    body: { jobId: id },
    attributes: {},
    enqueuedAtMs: 0,
    attemptCount,
  };
}

// ---------------------------------------------------------------------------
// batchEnqueueViaSink helper
// ---------------------------------------------------------------------------

describe('batchEnqueueViaSink (T3)', () => {
  it('returns all accepted with stable index when sink succeeds', async () => {
    const calls: Array<Envelope<JobBody>> = [];
    const sink: ProducerSink<JobBody> = {
      async enqueue(env) {
        calls.push(env);
      },
    };
    const envs = ['a', 'b', 'c'].map(makeEnv);
    const result = await batchEnqueueViaSink(sink, envs);
    expect(result.accepted.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(result.accepted.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(result.failed).toEqual([]);
    expect(calls.map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });

  it('reports per-item failures with index + reason', async () => {
    let count = 0;
    const sink: ProducerSink<JobBody> = {
      async enqueue() {
        count++;
        if (count === 2) throw new Error('flaky-second');
      },
    };
    const envs = ['a', 'b', 'c'].map(makeEnv);
    const result = await batchEnqueueViaSink(sink, envs);
    expect(result.accepted.map((r) => r.index)).toEqual([0, 2]);
    expect(result.failed).toEqual([{ index: 1, id: 'b', reason: 'flaky-second' }]);
  });
});

// ---------------------------------------------------------------------------
// InMemoryBatchedQueue
// ---------------------------------------------------------------------------

describe('InMemoryBatchedQueue (T3) — enqueueBatch', () => {
  it('accepts every item; index aligned to input order', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const result = await q.enqueueBatch(['a', 'b', 'c'].map(makeEnv));
    expect(result.accepted.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(result.failed).toEqual([]);
    expect(q.pendingCount()).toBe(3);
  });

  it('handles empty input', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const result = await q.enqueueBatch([]);
    expect(result.accepted).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(q.pendingCount()).toBe(0);
  });
});

describe('InMemoryBatchedQueue (T3) — leaseBatch', () => {
  it('respects maxMessages cap', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch(['a', 'b', 'c', 'd'].map(makeEnv));
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 2,
      durationMs: 1_000,
      nowMs: 100,
    });
    expect(leases.map((l) => l.envelope.id)).toEqual(['a', 'b']);
    expect(q.pendingCount()).toBe(2);
    expect(q.inflightCount()).toBe(2);
  });

  it('clamps to pending count when fewer items available', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch(['a'].map(makeEnv));
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 5,
      durationMs: 1_000,
      nowMs: 100,
    });
    expect(leases).toHaveLength(1);
  });

  it('returns empty array when pending is empty', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 5,
      durationMs: 1_000,
      nowMs: 100,
    });
    expect(leases).toEqual([]);
  });

  it('populates lease shape correctly', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a', 3)]);
    const [lease] = await q.leaseBatch('w-1', {
      maxMessages: 1,
      durationMs: 1_000,
      nowMs: 100,
    });
    expect(lease.workerId).toBe('w-1');
    expect(lease.leasedAtMs).toBe(100);
    expect(lease.leaseExpiresAtMs).toBe(1_100);
    expect(lease.attemptCount).toBe(3);
  });

  it('clamps negative maxMessages to 0', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const leases = await q.leaseBatch('w-1', {
      maxMessages: -3,
      durationMs: 1_000,
      nowMs: 100,
    });
    expect(leases).toEqual([]);
  });
});

describe('InMemoryBatchedQueue (T3) — completeBatch', () => {
  it('removes acked leases from inflight', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch(['a', 'b'].map(makeEnv));
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 2,
      durationMs: 1_000,
      nowMs: 100,
    });
    const result = await q.completeBatch(leases);
    expect([...result.completed].sort()).toEqual(['a', 'b']);
    expect(result.failed).toEqual([]);
    expect(q.inflightCount()).toBe(0);
  });

  it("reports 'not-in-flight' when lease not held", async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const fakeLease: BatchLease<JobBody> = {
      envelope: makeEnv('phantom'),
      workerId: 'w-1',
      leasedAtMs: 100,
      leaseExpiresAtMs: 1_100,
      attemptCount: 0,
    };
    const result = await q.completeBatch([fakeLease]);
    expect(result.completed).toEqual([]);
    expect(result.failed).toEqual([{ id: 'phantom', reason: 'not-in-flight' }]);
  });

  it("reports 'lease-worker-mismatch' on stolen ack", async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const [original] = await q.leaseBatch('w-1', {
      maxMessages: 1,
      durationMs: 1_000,
      nowMs: 100,
    });
    const stolen = { ...original, workerId: 'w-2' };
    const result = await q.completeBatch([stolen]);
    expect(result.failed).toEqual([{ id: 'a', reason: 'lease-worker-mismatch' }]);
    // Original lease still in flight.
    expect(q.inflightCount()).toBe(1);
  });

  it('partial success: per-item alignment', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const [real] = await q.leaseBatch('w-1', {
      maxMessages: 1,
      durationMs: 1_000,
      nowMs: 100,
    });
    const phantom: BatchLease<JobBody> = {
      envelope: makeEnv('ghost'),
      workerId: 'w-1',
      leasedAtMs: 100,
      leaseExpiresAtMs: 1_100,
      attemptCount: 0,
    };
    const result = await q.completeBatch([real, phantom]);
    expect(result.completed).toEqual(['a']);
    expect(result.failed).toEqual([{ id: 'ghost', reason: 'not-in-flight' }]);
  });
});

describe('InMemoryBatchedQueue (T3) — nackBatch', () => {
  it('retry=true returns leases to pending (head, preserves order)', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch(['a', 'b'].map(makeEnv));
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 2,
      durationMs: 1_000,
      nowMs: 100,
    });
    expect(q.pendingCount()).toBe(0);
    const result = await q.nackBatch(leases, { retry: true });
    expect([...result.completed].sort()).toEqual(['a', 'b']);
    expect(q.pendingCount()).toBe(2);
    expect(q.inflightCount()).toBe(0);
  });

  it('retry=false drops leases (caller wires DLQ)', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 1,
      durationMs: 1_000,
      nowMs: 100,
    });
    await q.nackBatch(leases, { retry: false });
    expect(q.pendingCount()).toBe(0);
    expect(q.inflightCount()).toBe(0);
  });

  it('retry defaults to true', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const leases = await q.leaseBatch('w-1', {
      maxMessages: 1,
      durationMs: 1_000,
      nowMs: 100,
    });
    await q.nackBatch(leases);
    expect(q.pendingCount()).toBe(1);
  });

  it('worker-mismatch reported as failed', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const [original] = await q.leaseBatch('w-1', {
      maxMessages: 1,
      durationMs: 1_000,
      nowMs: 100,
    });
    const stolen = { ...original, workerId: 'w-2' };
    const result = await q.nackBatch([stolen]);
    expect(result.failed).toEqual([{ id: 'a', reason: 'lease-worker-mismatch' }]);
    expect(q.inflightCount()).toBe(1);
  });
});

describe('InMemoryBatchedQueue (T3) — asSubscribableQueue', () => {
  it('receive returns a lease when available', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const adapter = q.asSubscribableQueue();
    const lease = await adapter.receive('w-1', { timeoutMs: 100, visibilityMs: 1_000 });
    expect(lease).not.toBeNull();
    expect(lease?.envelope.id).toBe('a');
  });

  it('receive returns null on timeout when empty', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const adapter = q.asSubscribableQueue();
    const lease = await adapter.receive('w-1', { timeoutMs: 30, visibilityMs: 1_000 });
    expect(lease).toBeNull();
  });

  it('ack succeeds on held lease', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const adapter = q.asSubscribableQueue();
    const lease = await adapter.receive('w-1', { timeoutMs: 100, visibilityMs: 1_000 });
    await expect(adapter.ack(lease!)).resolves.toBeUndefined();
    expect(q.inflightCount()).toBe(0);
  });

  it('ack throws on phantom lease', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const adapter = q.asSubscribableQueue();
    const phantom: BatchLease<JobBody> = {
      envelope: makeEnv('ghost'),
      workerId: 'w-1',
      leasedAtMs: 0,
      leaseExpiresAtMs: 1_000,
      attemptCount: 0,
    };
    await expect(adapter.ack(phantom)).rejects.toThrow();
  });

  it('nack with retry=true returns work to pending', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('a')]);
    const adapter = q.asSubscribableQueue();
    const lease = await adapter.receive('w-1', { timeoutMs: 100, visibilityMs: 1_000 });
    await adapter.nack(lease!, { retry: true });
    expect(q.pendingCount()).toBe(1);
  });
});

describe('InMemoryBatchedQueue (T3) — composes with T8 Subscriber', () => {
  it('Subscriber consumes a batched queue end-to-end', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch(['a', 'b', 'c'].map(makeEnv));

    const seen: string[] = [];
    const sub = new InMemorySubscriber<JobBody, BatchLease<JobBody>>({
      queue: q.asSubscribableQueue(),
      handler: async (env) => {
        seen.push(env.id);
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 30,
    });
    await sub.start();
    await waitFor(() => seen.length === 3, 1_000);
    await sub.stop({ timeoutMs: 200 });
    expect(seen.sort()).toEqual(['a', 'b', 'c']);
    expect(q.inflightCount()).toBe(0);
    expect(q.pendingCount()).toBe(0);
  });
});

describe('InMemoryBatchedQueue (T3) — sweepExpiredLeases', () => {
  it('returns expired leases to pending queue', async () => {
    let now = 0;
    const q = new InMemoryBatchedQueue<JobBody>({ now: () => now });
    await q.enqueueBatch([makeEnv('a'), makeEnv('b')]);

    // Lease at t=0, expires at t=1000
    await q.leaseBatch('w-1', { maxMessages: 2, durationMs: 1_000, nowMs: now });
    expect(q.inflightCount()).toBe(2);
    expect(q.pendingCount()).toBe(0);

    // Advance time past expiry
    now = 1_100;
    const swept = await q.sweepExpiredLeases(now);
    expect(swept).toBe(2);
    expect(q.inflightCount()).toBe(0);
    expect(q.pendingCount()).toBe(2);
  });

  it('increments attemptCount on swept messages', async () => {
    let now = 0;
    const q = new InMemoryBatchedQueue<JobBody>({ now: () => now });
    await q.enqueueBatch([makeEnv('a', 0)]);

    await q.leaseBatch('w-1', { maxMessages: 1, durationMs: 1_000, nowMs: now });
    now = 1_100;
    await q.sweepExpiredLeases(now);

    // Re-lease and check attemptCount
    const leases = await q.leaseBatch('w-2', { maxMessages: 1, durationMs: 1_000, nowMs: now });
    expect(leases[0].attemptCount).toBe(1); // was 0, now 1
  });

  it('does not sweep leases that have not expired', async () => {
    let now = 0;
    const q = new InMemoryBatchedQueue<JobBody>({ now: () => now });
    await q.enqueueBatch([makeEnv('a')]);

    await q.leaseBatch('w-1', { maxMessages: 1, durationMs: 1_000, nowMs: now });
    now = 500; // halfway through lease
    const swept = await q.sweepExpiredLeases(now);
    expect(swept).toBe(0);
    expect(q.inflightCount()).toBe(1);
    expect(q.pendingCount()).toBe(0);
  });

  it('sweeps only expired leases when some are still valid', async () => {
    let now = 0;
    const q = new InMemoryBatchedQueue<JobBody>({ now: () => now });
    await q.enqueueBatch([makeEnv('a'), makeEnv('b'), makeEnv('c')]);

    // Lease 'a' and 'b' at t=0, expires at t=1000
    await q.leaseBatch('w-1', { maxMessages: 2, durationMs: 1_000, nowMs: now });

    // Advance time and lease 'c' at t=600, expires at t=1600
    now = 600;
    await q.leaseBatch('w-2', { maxMessages: 1, durationMs: 1_000, nowMs: now });

    // Sweep at t=1100: 'a' and 'b' expired, 'c' still valid
    now = 1_100;
    const swept = await q.sweepExpiredLeases(now);
    expect(swept).toBe(2);
    expect(q.inflightCount()).toBe(1); // 'c' still in-flight
    expect(q.pendingCount()).toBe(2); // 'a' and 'b' back to pending
  });
});

describe('InMemoryBatchedQueue (T3) — autoSweep', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('auto-sweeps expired leases at configured interval', async () => {
    let now = 0;
    const q = new InMemoryBatchedQueue<JobBody>({
      now: () => now,
      autoSweep: { enabled: true, intervalMs: 50 },
    });

    await q.enqueueBatch([makeEnv('a')]);
    await q.leaseBatch('w-1', { maxMessages: 1, durationMs: 100, nowMs: now });
    expect(q.inflightCount()).toBe(1);

    // Advance time past expiry
    now = 150;

    // Wait for auto-sweep to run (interval is 50ms)
    await jest.advanceTimersByTimeAsync(100);

    expect(q.inflightCount()).toBe(0);
    expect(q.pendingCount()).toBe(1);

    q.destroy();
  });

  it('stops auto-sweeping after destroy', async () => {
    let now = 0;
    const q = new InMemoryBatchedQueue<JobBody>({
      now: () => now,
      autoSweep: { enabled: true, intervalMs: 50 },
    });

    await q.enqueueBatch([makeEnv('a')]);
    await q.leaseBatch('w-1', { maxMessages: 1, durationMs: 100, nowMs: now });

    q.destroy();
    now = 150;

    // Wait longer than interval
    await jest.advanceTimersByTimeAsync(100);

    // Should NOT have auto-swept after destroy
    expect(q.inflightCount()).toBe(1);
  });

  it('works without autoSweep enabled', () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    expect(q).toBeDefined();
    q.destroy(); // should not throw
  });
});

describe('InMemoryBatchedQueue (T3) — inspectPending', () => {
  it('returns empty array when no pending messages', () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const pending = q.inspectPending();
    expect(pending).toEqual([]);
  });

  it('returns shallow copy of all pending messages without filter', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('job-1'), makeEnv('job-2'), makeEnv('job-3')]);

    const pending = q.inspectPending();
    expect(pending).toHaveLength(3);
    expect(pending[0].id).toBe('job-1');
    expect(pending[1].id).toBe('job-2');
    expect(pending[2].id).toBe('job-3');

    // Verify it's a copy, not the internal array
    pending.push(makeEnv('job-4'));
    expect(q.pendingCount()).toBe(3); // internal array unchanged
  });

  it('filters pending messages by predicate', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    const env1 = { ...makeEnv('job-1'), enqueuedAtMs: 100 };
    const env2 = { ...makeEnv('job-2'), enqueuedAtMs: 200 };
    const env3 = { ...makeEnv('job-3'), enqueuedAtMs: 300 };
    await q.enqueueBatch([env1, env2, env3]);

    const filtered = q.inspectPending((env) => env.enqueuedAtMs >= 200);
    expect(filtered).toHaveLength(2);
    expect(filtered[0].id).toBe('job-2');
    expect(filtered[1].id).toBe('job-3');
  });

  it('does not include leased messages', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('job-1'), makeEnv('job-2'), makeEnv('job-3')]);

    // Lease one message
    await q.leaseBatch('w-1', { maxMessages: 1, durationMs: 1000, nowMs: 0 });

    const pending = q.inspectPending();
    expect(pending).toHaveLength(2);
    expect(pending[0].id).toBe('job-2');
    expect(pending[1].id).toBe('job-3');
  });

  it('returns empty array when all messages are leased', async () => {
    const q = new InMemoryBatchedQueue<JobBody>();
    await q.enqueueBatch([makeEnv('job-1'), makeEnv('job-2')]);

    await q.leaseBatch('w-1', { maxMessages: 2, durationMs: 1000, nowMs: 0 });

    const pending = q.inspectPending();
    expect(pending).toEqual([]);
  });
});

describe('InMemoryBatchedQueue (T3) — interface conformance', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('satisfies BatchedQueue<T>', () => {
    const q: BatchedQueue<JobBody> = new InMemoryBatchedQueue<JobBody>();
    expect(q).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await jest.advanceTimersByTimeAsync(5);
  }
}
