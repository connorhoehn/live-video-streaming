/**
 * Unit tests for RetryBackoffQueue (Phase U2 / v0.9.0).
 *
 * Verifies:
 *   - retryCount + nextAttemptAt bookkeeping per hint
 *   - drain skips gated hints
 *   - drain re-yields hints after backoff elapses
 *   - exponential backoff curve (with deterministic clock + RNG)
 *   - jitter actually varies the computed backoff
 *   - backoff capped at maxBackoffMs
 *   - DLQ routing on max retries
 *   - DLQ handler error preserves the hint for retry
 *   - successful first attempt: ack clears state
 */

import { RetryBackoffQueue } from '../../../../src/messaging/handoff/RetryBackoffQueue';
import type { Hint } from '../../../../src/messaging/handoff/HintedHandoffQueue';

/**
 * Drain helper — pulls at most one hint from the queue's drain iterator.
 * Returns undefined if no eligible hint is currently available.
 */
async function drainOne(
  q: RetryBackoffQueue,
  target: string,
): Promise<Hint | undefined> {
  const it = q.drain(target)[Symbol.asyncIterator]();
  const r = await it.next();
  return r.done ? undefined : r.value;
}

/** Drain all currently-eligible hints into an array. */
async function drainAll(
  q: RetryBackoffQueue,
  target: string,
): Promise<Hint[]> {
  const out: Hint[] = [];
  for await (const h of q.drain(target)) {
    out.push(h);
  }
  return out;
}

describe('RetryBackoffQueue', () => {
  it('successful first attempt: hint acked, retryCount stays 0', async () => {
    const q = new RetryBackoffQueue();
    await q.start();

    const id = await q.enqueue('node-x', 'msg');
    expect(q.getRetryMeta(id)).toEqual({ retryCount: 0, nextAttemptAt: 0 });

    const h = await drainOne(q, 'node-x');
    expect(h?.id).toBe(id);
    expect(q.getRetryMeta(id)?.retryCount).toBe(0);

    await q.ack(id);
    expect(q.sizeFor('node-x')).toBe(0);
    expect(q.getRetryMeta(id)).toBeNull();

    await q.stop();
  });

  it('failed attempt → nack increments retryCount and sets nextAttemptAt > now', async () => {
    let now = 1000;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 200,
    });
    await q.start();

    const id = await q.enqueue('node-x', 'will-fail');
    const h = await drainOne(q, 'node-x');
    expect(h?.id).toBe(id);

    await q.nack(id);
    const meta = q.getRetryMeta(id)!;
    expect(meta.retryCount).toBe(1);
    expect(meta.nextAttemptAt).toBe(1000 + 200);

    await q.stop();
  });

  it('drain skips hints with nextAttemptAt > now', async () => {
    let now = 1000;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 500,
    });
    await q.start();

    const id = await q.enqueue('node-x', 'gated');
    const h1 = await drainOne(q, 'node-x');
    expect(h1?.id).toBe(id);
    await q.nack(id);

    // Still gated.
    expect(q.getRetryMeta(id)!.nextAttemptAt).toBe(1500);

    // Drain immediately — gated hint should be skipped, iterator is empty.
    const before = await drainAll(q, 'node-x');
    expect(before).toHaveLength(0);

    // Hint is still in the queue — just not yielded.
    expect(q.sizeFor('node-x')).toBe(1);

    await q.stop();
  });

  it('after enough time passes, drain yields the hint again', async () => {
    let now = 1000;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 500,
    });
    await q.start();

    const id = await q.enqueue('node-x', 'eventually');
    await drainOne(q, 'node-x');
    await q.nack(id);

    // Advance clock past the backoff.
    now = 1600;

    const h = await drainOne(q, 'node-x');
    expect(h?.id).toBe(id);
    expect(q.getRetryMeta(id)!.retryCount).toBe(1);

    await q.ack(id);
    await q.stop();
  });

  it('multiple gated hints + one ready: drain yields only the ready one', async () => {
    let now = 1000;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 500,
    });
    await q.start();

    const idA = await q.enqueue('node-x', 'A');
    const idB = await q.enqueue('node-x', 'B');
    const idC = await q.enqueue('node-x', 'C');

    // Fail A and B (they're now gated until now=1500).
    const a = await drainOne(q, 'node-x');
    expect(a?.id).toBe(idA);
    await q.nack(idA);

    const b = await drainOne(q, 'node-x');
    expect(b?.id).toBe(idB);
    await q.nack(idB);

    // Now drain — should yield only C.
    const yielded = await drainAll(q, 'node-x');
    expect(yielded.map((h) => h.id)).toEqual([idC]);

    await q.stop();
  });

  it('exponential backoff: 200, 400, 800, 1600 (jitter=0)', async () => {
    let now = 1000;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 200,
      backoffMultiplier: 2,
      maxRetries: 10,
    });
    await q.start();

    const id = await q.enqueue('node-x', 'curve');

    const expected = [200, 400, 800, 1600];
    for (let i = 0; i < expected.length; i++) {
      // Advance time past previous backoff so drain yields it.
      const h = await drainOne(q, 'node-x');
      expect(h?.id).toBe(id);
      const beforeNow = now;
      await q.nack(id);
      const meta = q.getRetryMeta(id)!;
      expect(meta.retryCount).toBe(i + 1);
      expect(meta.nextAttemptAt - beforeNow).toBe(expected[i]);
      now = meta.nextAttemptAt; // advance just to the gate
    }

    await q.stop();
  });

  it('backoff capped at maxBackoffMs', async () => {
    let now = 0;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 100,
      backoffMultiplier: 10,
      maxBackoffMs: 5_000,
      maxRetries: 10,
    });
    await q.start();

    const id = await q.enqueue('node-x', 'cap');

    // Sequence (jitter=0):
    //   try1: min(100 * 10^0, 5000) = 100
    //   try2: min(100 * 10^1, 5000) = 1000
    //   try3: min(100 * 10^2, 5000) = 5000  (cap kicks in)
    //   try4: min(100 * 10^3, 5000) = 5000
    const expected = [100, 1000, 5000, 5000];
    for (let i = 0; i < expected.length; i++) {
      const h = await drainOne(q, 'node-x');
      expect(h?.id).toBe(id);
      const beforeNow = now;
      await q.nack(id);
      const meta = q.getRetryMeta(id)!;
      expect(meta.nextAttemptAt - beforeNow).toBe(expected[i]);
      now = meta.nextAttemptAt;
    }

    await q.stop();
  });

  it('jitter varies the backoff (sample N times, std dev > 0)', async () => {
    const samples: number[] = [];
    for (let i = 0; i < 50; i++) {
      // Fresh queue each time; deterministic clock so the only variation is RNG.
      const q = new RetryBackoffQueue({
        now: () => 0,
        jitter: 0.5,
        initialBackoffMs: 1000,
        // Use a varying RNG.
        random: () => Math.random(),
      });
      await q.start();
      const id = await q.enqueue('node-x', 'j');
      await drainOne(q, 'node-x');
      await q.nack(id);
      samples.push(q.getRetryMeta(id)!.nextAttemptAt);
      await q.stop();
    }
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const variance =
      samples.reduce((acc, x) => acc + (x - mean) ** 2, 0) / samples.length;
    const stddev = Math.sqrt(variance);
    expect(stddev).toBeGreaterThan(0);
    // All within [500, 1500] given jitter=0.5 and base=1000.
    for (const s of samples) {
      expect(s).toBeGreaterThanOrEqual(500);
      expect(s).toBeLessThanOrEqual(1500);
    }
  });

  it('jitter=0 produces deterministic backoff', async () => {
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const q = new RetryBackoffQueue({
        now: () => 0,
        jitter: 0,
        initialBackoffMs: 200,
        random: () => 0.5,
      });
      await q.start();
      const id = await q.enqueue('node-x', 'd');
      await drainOne(q, 'node-x');
      await q.nack(id);
      samples.push(q.getRetryMeta(id)!.nextAttemptAt);
      await q.stop();
    }
    expect(new Set(samples).size).toBe(1);
    expect(samples[0]).toBe(200);
  });

  it('after maxRetries: dlqHandler called with hint, then hint removed', async () => {
    const dlqCalls: { hint: Hint; reason: string }[] = [];
    let now = 0;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 10,
      maxRetries: 3,
      dlqHandler: async (hint, reason) => {
        dlqCalls.push({ hint, reason });
      },
    });
    await q.start();

    const id = await q.enqueue('node-x', 'dies-eventually');

    // Retries 1, 2 — hint stays, gated, then re-yielded.
    for (let i = 0; i < 2; i++) {
      const h = await drainOne(q, 'node-x');
      expect(h?.id).toBe(id);
      await q.nack(id);
      now = q.getRetryMeta(id)!.nextAttemptAt;
    }

    // Retry 3 (== maxRetries) → DLQ + remove.
    const h3 = await drainOne(q, 'node-x');
    expect(h3?.id).toBe(id);
    await q.nack(id);

    expect(dlqCalls).toHaveLength(1);
    expect(dlqCalls[0].hint.id).toBe(id);
    expect(dlqCalls[0].hint.payload.toString('utf8')).toBe('dies-eventually');
    expect(dlqCalls[0].reason).toBe('max-retries-exceeded');

    expect(q.sizeFor('node-x')).toBe(0);
    expect(q.getRetryMeta(id)).toBeNull();

    await q.stop();
  });

  it('without dlqHandler: hint is still removed after maxRetries', async () => {
    let now = 0;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 10,
      maxRetries: 2,
    });
    await q.start();

    const id = await q.enqueue('node-x', 'no-dlq');

    // Retry 1.
    await drainOne(q, 'node-x');
    await q.nack(id);
    now = q.getRetryMeta(id)!.nextAttemptAt;

    // Retry 2 (== maxRetries) → removed silently.
    await drainOne(q, 'node-x');
    await q.nack(id);

    expect(q.sizeFor('node-x')).toBe(0);
    expect(q.getRetryMeta(id)).toBeNull();

    await q.stop();
  });

  it('dlqHandler that throws: hint NOT removed; next drain re-yields it', async () => {
    let now = 0;
    let firstCall = true;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 10,
      maxRetries: 2,
      dlqHandler: async () => {
        if (firstCall) {
          firstCall = false;
          throw new Error('persist failed');
        }
      },
    });
    await q.start();

    const id = await q.enqueue('node-x', 'sticky');

    await drainOne(q, 'node-x');
    await q.nack(id);
    now = q.getRetryMeta(id)!.nextAttemptAt;

    await drainOne(q, 'node-x');
    await expect(q.nack(id)).rejects.toThrow(/persist failed/);

    // Hint still in queue.
    expect(q.sizeFor('node-x')).toBe(1);

    // Retry the DLQ — succeeds this time, hint removed.
    const h = await drainOne(q, 'node-x');
    expect(h?.id).toBe(id);
    await q.nack(id);
    expect(q.sizeFor('node-x')).toBe(0);

    await q.stop();
  });

  it('drain respects FIFO across mixed gated and ready hints', async () => {
    let now = 1000;
    const q = new RetryBackoffQueue({
      now: () => now,
      jitter: 0,
      initialBackoffMs: 100,
    });
    await q.start();

    const a = await q.enqueue('node-x', 'A');
    const b = await q.enqueue('node-x', 'B');
    const c = await q.enqueue('node-x', 'C');

    // Drain & nack A only.
    const ha = await drainOne(q, 'node-x');
    expect(ha?.id).toBe(a);
    await q.nack(a);

    // Now B and C are eligible (in FIFO order) — A is gated.
    const yielded = await drainAll(q, 'node-x');
    expect(yielded.map((h) => h.id)).toEqual([b, c]);

    // Ack them so they don't interfere later.
    await q.ack(b);
    await q.ack(c);

    // Advance time past A's backoff.
    now = 2000;
    const final = await drainAll(q, 'node-x');
    expect(final.map((h) => h.id)).toEqual([a]);

    await q.stop();
  });

  it('preserves parent queue-full behavior (additive, not breaking)', async () => {
    const q = new RetryBackoffQueue({ maxQueueDepth: 3 });
    await q.start();

    const fired: Array<{ targetNodeId: string; dropped: Hint }> = [];
    q.on('queue-full', (e) => fired.push(e));

    await q.enqueue('node-x', 'a');
    await q.enqueue('node-x', 'b');
    await q.enqueue('node-x', 'c');
    await q.enqueue('node-x', 'd'); // evicts 'a'

    expect(q.sizeFor('node-x')).toBe(3);
    expect(fired).toHaveLength(1);
    expect(fired[0].dropped.payload.toString('utf8')).toBe('a');

    await q.stop();
  });

  it('rejects jitter outside [0, 1]', () => {
    expect(() => new RetryBackoffQueue({ jitter: -0.1 })).toThrow(/jitter/i);
    expect(() => new RetryBackoffQueue({ jitter: 1.5 })).toThrow(/jitter/i);
  });

  it('nack on unknown hint id is a no-op', async () => {
    const q = new RetryBackoffQueue();
    await q.start();
    await expect(q.nack('does-not-exist')).resolves.toBeUndefined();
    await q.stop();
  });

  it('ack on unknown hint id is a no-op (parity with parent)', async () => {
    const q = new RetryBackoffQueue();
    await q.start();
    await expect(q.ack('does-not-exist')).resolves.toBeUndefined();
    await q.stop();
  });

  it('default jitter (0.2) varies samples while staying within bounds', async () => {
    // Use defaults; we don't override jitter or random.
    const samples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const q = new RetryBackoffQueue({ now: () => 0, initialBackoffMs: 1000 });
      await q.start();
      const id = await q.enqueue('node-x', 'd');
      await drainOne(q, 'node-x');
      await q.nack(id);
      samples.push(q.getRetryMeta(id)!.nextAttemptAt);
      await q.stop();
    }
    // jitter=0.2, base=1000 → window [800, 1200].
    for (const s of samples) {
      expect(s).toBeGreaterThanOrEqual(800);
      expect(s).toBeLessThanOrEqual(1200);
    }
    // Almost certainly some variation across 30 samples with jitter=0.2.
    expect(new Set(samples).size).toBeGreaterThan(1);
  });
});
