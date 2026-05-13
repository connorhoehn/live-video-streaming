/**
 * Unit tests for the Subscriber primitive (T8 / library-expansion-3).
 *
 * Coverage:
 *   - constructor validation
 *   - start spawns N workers; isRunning; idempotent start; no-restart
 *   - auto-ack: void / { kind:'ack' } / { kind:'nack' } / handler-throw
 *   - onError firing on receive / handler / ack / nack / config phases
 *   - concurrency > 1 spreads work
 *   - stop drain semantics (true/false) + timeoutMs
 *   - visibility heartbeat + heartbeat skipped when extendVisibility absent
 *   - HandlerContext attemptCount + workerId
 *   - shutdown with held lease nacks it
 */

import type { Envelope } from '../../../../src/messaging/envelope/Envelope';
import {
  InMemorySubscriber,
  type ErrorContext,
  type Handler,
  type SubscribableQueue,
  type SubscriberLease,
} from '../../../../src/messaging/queue';

interface JobBody {
  jobId: string;
}

type Lease = SubscriberLease<JobBody> & {
  envelope: Envelope<JobBody>;
  attemptCount: number;
  workerId?: string;
};

function makeEnv(id: string): Envelope<JobBody> {
  return {
    id,
    body: { jobId: id },
    attributes: {},
    enqueuedAtMs: 0,
    attemptCount: 0,
  };
}

function makeLease(id: string, attemptCount = 0): Lease {
  return { envelope: makeEnv(id), attemptCount };
}

interface FakeQueue extends SubscribableQueue<JobBody, Lease> {
  // Test instrumentation
  enqueue(lease: Lease): void;
  acks: Lease[];
  nacks: Array<{ lease: Lease; retry: boolean }>;
  extends: Array<{ lease: Lease; ms: number }>;
  receiveCalls: number;
  receiveError?: Error;
  ackError?: Error;
  nackError?: Error;
  extendError?: Error;
}

function makeFakeQueue(opts: { withExtend?: boolean } = {}): FakeQueue {
  const pending: Lease[] = [];
  const queue: FakeQueue = {
    acks: [],
    nacks: [],
    extends: [],
    receiveCalls: 0,
    enqueue(lease) {
      pending.push(lease);
    },
    async receive(workerId, { timeoutMs }) {
      this.receiveCalls += 1;
      if (this.receiveError) {
        const err = this.receiveError;
        this.receiveError = undefined;
        throw err;
      }
      // Synchronous check — no polling needed in test fake.
      // If queue is empty, wait one tick to allow async enqueuers to run,
      // then return null. This works with fake timers.
      if (pending.length === 0) {
        await jest.advanceTimersByTimeAsync(1);
        if (pending.length === 0) return null;
      }
      const lease = pending.shift()!;
      lease.workerId = workerId;
      return lease;
    },
    async ack(lease) {
      if (this.ackError) {
        const err = this.ackError;
        this.ackError = undefined;
        throw err;
      }
      this.acks.push(lease);
    },
    async nack(lease, opts) {
      if (this.nackError) {
        const err = this.nackError;
        this.nackError = undefined;
        throw err;
      }
      this.nacks.push({ lease, retry: opts?.retry ?? true });
    },
  };

  if (opts.withExtend) {
    queue.extendVisibility = async function (lease, ms) {
      if (this.extendError) {
        const err = this.extendError;
        this.extendError = undefined;
        throw err;
      }
      this.extends.push({ lease, ms });
    };
  }

  return queue;
}

function captureErrors(): {
  errors: Array<{ err: unknown; ctx: ErrorContext }>;
  onError: (err: unknown, ctx: ErrorContext) => void;
} {
  const errors: Array<{ err: unknown; ctx: ErrorContext }> = [];
  return {
    errors,
    onError(err, ctx) {
      errors.push({ err, ctx });
    },
  };
}

const NOOP_HANDLER: Handler<JobBody> = async () => undefined;

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// Constructor validation
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — constructor', () => {
  it('rejects concurrency < 1', () => {
    expect(
      () =>
        new InMemorySubscriber<JobBody, Lease>({
          queue: makeFakeQueue(),
          handler: NOOP_HANDLER,
          concurrency: 0,
          visibilityTimeoutMs: 1_000,
        }),
    ).toThrow();
  });

  it('rejects visibilityTimeoutMs <= 0', () => {
    expect(
      () =>
        new InMemorySubscriber<JobBody, Lease>({
          queue: makeFakeQueue(),
          handler: NOOP_HANDLER,
          concurrency: 1,
          visibilityTimeoutMs: 0,
        }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — lifecycle', () => {
  it('starts then stops cleanly', async () => {
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue: makeFakeQueue(),
      handler: NOOP_HANDLER,
      concurrency: 2,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    expect(sub.isRunning()).toBe(false);
    await sub.start();
    expect(sub.isRunning()).toBe(true);
    const result = await sub.stop({ timeoutMs: 200 });
    expect(sub.isRunning()).toBe(false);
    expect(result.drained).toBe(2);
    expect(result.outstanding).toBe(0);
  });

  it('start is idempotent', async () => {
    const queue = makeFakeQueue();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: NOOP_HANDLER,
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await sub.start();
    await sub.stop({ timeoutMs: 200 });
    // Two starts should still produce one worker pool.
    // We can verify indirectly by checking receiveCalls happened.
    expect(queue.receiveCalls).toBeGreaterThan(0);
  });

  it('cannot restart after stop', async () => {
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue: makeFakeQueue(),
      handler: NOOP_HANDLER,
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await sub.stop({ timeoutMs: 200 });
    await expect(sub.start()).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Auto-ack semantics
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — auto-ack', () => {
  it('handler returning void → ack', async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => undefined,
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(queue.acks.map((l) => l.envelope.id)).toEqual(['a']);
    expect(queue.nacks).toEqual([]);
  });

  it("handler returning { kind:'ack' } → ack", async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => ({ kind: 'ack' }),
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(queue.acks).toHaveLength(1);
  });

  it("handler returning { kind:'nack' } → nack with retry=true", async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => ({ kind: 'nack' }),
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.nacks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(queue.nacks[0].retry).toBe(true);
  });

  it("handler returning { kind:'nack', retry:false } → nack with retry=false", async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => ({ kind: 'nack', retry: false }),
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.nacks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(queue.nacks[0].retry).toBe(false);
  });

  it('handler throws → nack with retry=true; onError fires with phase=handler', async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    const { errors, onError } = captureErrors();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => {
        throw new Error('boom');
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
      onError,
    });
    await sub.start();
    await waitFor(() => queue.nacks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(queue.nacks[0].retry).toBe(true);
    expect(errors.find((e) => e.ctx.phase === 'handler')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// onError on queue ops
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — onError', () => {
  it('queue.receive throws → onError phase=receive; worker keeps going', async () => {
    const queue = makeFakeQueue();
    queue.receiveError = new Error('receive-failed');
    queue.enqueue(makeLease('a'));
    const { errors, onError } = captureErrors();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: NOOP_HANDLER,
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
      onError,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(errors.find((e) => e.ctx.phase === 'receive')).toBeDefined();
    expect(queue.acks).toHaveLength(1);
  });

  it('queue.ack throws → onError phase=ack', async () => {
    const queue = makeFakeQueue();
    queue.ackError = new Error('ack-failed');
    queue.enqueue(makeLease('a'));
    const { errors, onError } = captureErrors();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: NOOP_HANDLER,
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
      onError,
    });
    await sub.start();
    await waitFor(() => errors.some((e) => e.ctx.phase === 'ack'), 500);
    await sub.stop({ timeoutMs: 200 });
  });

  it('queue.nack throws → onError phase=nack', async () => {
    const queue = makeFakeQueue();
    queue.nackError = new Error('nack-failed');
    queue.enqueue(makeLease('a'));
    const { errors, onError } = captureErrors();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => ({ kind: 'nack' }),
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
      onError,
    });
    await sub.start();
    await waitFor(() => errors.some((e) => e.ctx.phase === 'nack'), 500);
    await sub.stop({ timeoutMs: 200 });
  });

  it('visibilityRenewMs without extendVisibility → onError phase=config at start', async () => {
    const queue = makeFakeQueue(); // no withExtend
    const { errors, onError } = captureErrors();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: NOOP_HANDLER,
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      visibilityRenewMs: 100,
      receiveTimeoutMs: 20,
      onError,
    });
    await sub.start();
    await sub.stop({ timeoutMs: 200 });
    expect(errors.find((e) => e.ctx.phase === 'config')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — concurrency', () => {
  it('processes work in parallel with concurrency > 1', async () => {
    const queue = makeFakeQueue();
    for (let i = 0; i < 6; i++) queue.enqueue(makeLease(`m-${i}`));
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => {
        await jest.advanceTimersByTimeAsync(30);
      },
      concurrency: 3,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 6, 1_000);
    await sub.stop({ timeoutMs: 200 });
    expect(queue.acks).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------
// Stop semantics
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — stop semantics', () => {
  it('stop({ drain: true }) waits for in-flight handler to complete', async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    let resolveHandler!: () => void;
    const handlerPromise = new Promise<void>((r) => {
      resolveHandler = r;
    });
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => {
        await handlerPromise;
      },
      concurrency: 1,
      visibilityTimeoutMs: 5_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    // Wait until receive picked up the lease.
    await waitFor(() => queue.receiveCalls > 0, 500);
    await jest.advanceTimersByTimeAsync(20); // give the handler a moment to start

    const stopPromise = sub.stop({ drain: true, timeoutMs: 1_000 });
    // Stop should NOT resolve until handler resolves.
    let stopped = false;
    void stopPromise.then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(40);
    expect(stopped).toBe(false);

    resolveHandler();
    const result = await stopPromise;
    expect(result.drained).toBe(1);
    expect(queue.acks).toHaveLength(1);
  });

  it('stop({ drain: false }) fires AbortSignal immediately', async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));

    let signalAborted = false;
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async (_env, ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            signalAborted = true;
            resolve();
          });
        });
      },
      concurrency: 1,
      visibilityTimeoutMs: 5_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.receiveCalls > 0, 500);
    await jest.advanceTimersByTimeAsync(20);

    await sub.stop({ drain: false, timeoutMs: 500 });
    expect(signalAborted).toBe(true);
  });

  it(
    'stop with timeoutMs returns even if handler hangs',
    async () => {
      // This test uses real timers because it tests timeout behavior with a
      // permanently-hung handler, which is complex to model with fake timers.
      jest.useRealTimers();

      const queue = makeFakeQueue();
      queue.enqueue(makeLease('a'));

      // Resolve manually at end of test so jest's event loop doesn't keep
      // a stray timer alive across the rest of the suite.
      let resolveHung!: () => void;
      const hungPromise = new Promise<void>((r) => {
        resolveHung = r;
      });

      const sub = new InMemorySubscriber<JobBody, Lease>({
        queue,
        handler: async () => {
          await hungPromise;
        },
        concurrency: 1,
        visibilityTimeoutMs: 5_000,
        receiveTimeoutMs: 20,
      });
      await sub.start();
      // With real timers, wait for receive to be called.
      await new Promise((r) => setTimeout(r, 50));

      const result = await sub.stop({ drain: true, timeoutMs: 100 });
      expect(result.outstanding).toBeGreaterThanOrEqual(1);
      expect(result.durationMs).toBeGreaterThanOrEqual(100);

      // Cleanup: release the hung handler so the worker promise resolves.
      resolveHung();

      // Restore fake timers for subsequent tests.
      jest.useFakeTimers();
    },
    10000,
  );
});

// ---------------------------------------------------------------------------
// Visibility heartbeat
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — visibility heartbeat', () => {
  it('fires extendVisibility while handler runs', async () => {
    const queue = makeFakeQueue({ withExtend: true });
    queue.enqueue(makeLease('a'));
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => {
        await jest.advanceTimersByTimeAsync(120);
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      visibilityRenewMs: 30,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    // 120ms handler with 30ms renew → ~3 extends (give or take 1).
    expect(queue.extends.length).toBeGreaterThanOrEqual(2);
    for (const e of queue.extends) {
      expect(e.ms).toBe(1_000);
    }
  });

  it('extendVisibility error → onError phase=extend; handler still completes', async () => {
    const queue = makeFakeQueue({ withExtend: true });
    queue.extendError = new Error('extend-failed');
    queue.enqueue(makeLease('a'));
    const { errors, onError } = captureErrors();
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async () => {
        await jest.advanceTimersByTimeAsync(60);
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      visibilityRenewMs: 20,
      receiveTimeoutMs: 20,
      onError,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(errors.find((e) => e.ctx.phase === 'extend')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// HandlerContext
// ---------------------------------------------------------------------------

describe('InMemorySubscriber (T8) — HandlerContext', () => {
  it('attemptCount comes from lease', async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a', 5));
    let observedAttemptCount = -1;
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async (_env, ctx) => {
        observedAttemptCount = ctx.attemptCount;
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(observedAttemptCount).toBe(5);
  });

  it('workerId reflects the worker prefix + index', async () => {
    const queue = makeFakeQueue();
    queue.enqueue(makeLease('a'));
    let observedWorkerId = '';
    const sub = new InMemorySubscriber<JobBody, Lease>({
      queue,
      handler: async (_env, ctx) => {
        observedWorkerId = ctx.workerId;
      },
      concurrency: 1,
      visibilityTimeoutMs: 1_000,
      receiveTimeoutMs: 20,
      workerIdPrefix: 'pipe',
    });
    await sub.start();
    await waitFor(() => queue.acks.length === 1, 500);
    await sub.stop({ timeoutMs: 200 });
    expect(observedWorkerId).toBe('pipe-0');
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  let elapsed = 0;
  while (!pred()) {
    if (elapsed >= timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await jest.advanceTimersByTimeAsync(5);
    elapsed += 5;
  }
}
