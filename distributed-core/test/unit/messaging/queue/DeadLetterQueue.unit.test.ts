/**
 * Unit tests for the DLQ inspection + redrive primitives (T9 / library-expansion-3).
 *
 * Coverage:
 *   - put: new entry; idempotent upsert appends to attemptHistory
 *   - put: attemptHistory bounded by cap, oldest dropped first
 *   - peek: hit / miss
 *   - list: pagination via cursor; default limit; sinceMs / failureKindMatches filters
 *   - size: total + filtered
 *   - redrive: success removes; redriven count
 *   - redrive: missing id reported in failed list as 'not-found'
 *   - redrive: sink rejection captured in failed list with error message
 *   - redrive: resetAttempts rebuilds the envelope with attemptCount=0 and drops lastAttemptAtMs
 *   - redriveAll: filter applied; limit caps blast radius (default 100)
 *   - purge: counts matched ids; missing is no-op (not failure)
 *   - purgeAll: filter applied; default unlimited
 *   - constructor rejects attemptHistoryCap < 1
 *   - DLQEntry satisfies T13's DLQEntryLike via structural typing
 */

import { type Envelope } from '../../../../src/messaging/envelope/Envelope';
import {
  InMemoryDeadLetterQueue,
  aggregateFailures,
  type DLQEntry,
  type DLQEntryLike,
  type RedriveSink,
} from '../../../../src/messaging/queue';

interface JobBody {
  jobId: string;
}

function makeEnv(id: string, body: JobBody = { jobId: id }, attemptCount = 3): Envelope<JobBody> {
  return {
    id,
    body,
    attributes: {},
    enqueuedAtMs: 0,
    attemptCount,
    lastAttemptAtMs: 999,
  };
}

function makeSink(): RedriveSink<JobBody> & { calls: Array<Envelope<JobBody>> } {
  const calls: Array<Envelope<JobBody>> = [];
  return {
    calls,
    async enqueue(env) {
      calls.push(env);
    },
  };
}

function makeFailingSink(): RedriveSink<JobBody> {
  return {
    async enqueue() {
      throw new Error('source-queue-down');
    },
  };
}

describe('InMemoryDeadLetterQueue (T9) — put', () => {
  it('inserts a new entry on first put', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'oops', failedAtMs: 1_000, totalAttempts: 3 });
    const entry = await dlq.peek('a');
    expect(entry).not.toBeNull();
    expect(entry?.lastError).toBe('oops');
    expect(entry?.failedAtMs).toBe(1_000);
    expect(entry?.totalAttempts).toBe(3);
    expect(entry?.attemptHistory).toHaveLength(1);
    expect(entry?.attemptHistory[0]).toEqual({ atMs: 1_000, error: 'oops' });
  });

  it('repeat put for same id appends to attemptHistory and updates lastError', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'first', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('a'), { lastError: 'second', failedAtMs: 2_000, totalAttempts: 2 });
    const entry = await dlq.peek('a');
    expect(entry?.lastError).toBe('second');
    expect(entry?.totalAttempts).toBe(2);
    expect(entry?.attemptHistory).toHaveLength(2);
    expect(entry?.attemptHistory[0].error).toBe('first');
    expect(entry?.attemptHistory[1].error).toBe('second');
  });

  it('attemptHistory respects the cap, dropping oldest first', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({
      redriveSink: makeSink(),
      attemptHistoryCap: 3,
    });
    for (let i = 1; i <= 5; i++) {
      await dlq.put(makeEnv('a'), {
        lastError: `err-${i}`,
        failedAtMs: i * 1_000,
        totalAttempts: i,
      });
    }
    const entry = await dlq.peek('a');
    expect(entry?.attemptHistory).toHaveLength(3);
    expect(entry?.attemptHistory.map((r) => r.error)).toEqual(['err-3', 'err-4', 'err-5']);
  });

  it('rejects attemptHistoryCap < 1', () => {
    expect(
      () =>
        new InMemoryDeadLetterQueue<JobBody>({
          redriveSink: makeSink(),
          attemptHistoryCap: 0,
        }),
    ).toThrow();
  });
});

describe('InMemoryDeadLetterQueue (T9) — peek / size', () => {
  it('peek returns null for missing id', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    expect(await dlq.peek('nope')).toBeNull();
  });

  it('size reports total entries', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'X: 1', failedAtMs: 1, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'Y: 2', failedAtMs: 2, totalAttempts: 1 });
    expect(await dlq.size()).toBe(2);
  });

  it('size honors filter', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'X: 1', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'X: 2', failedAtMs: 5_000, totalAttempts: 1 });
    expect(await dlq.size({ filter: { sinceMs: 3_000 } })).toBe(1);
  });
});

describe('InMemoryDeadLetterQueue (T9) — list', () => {
  async function buildDLQ() {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      await dlq.put(makeEnv(id), {
        lastError: id === 'c' ? 'TimeoutError: stalled' : `Other: ${id}`,
        failedAtMs: id.charCodeAt(0),
        totalAttempts: 1,
      });
    }
    return dlq;
  }

  it('paginates via cursor (page size 2)', async () => {
    const dlq = await buildDLQ();
    const p1 = await dlq.list({ limit: 2 });
    expect(p1.items.map((e) => e.envelope.id)).toEqual(['a', 'b']);
    expect(p1.nextCursor).toBe('b');

    const p2 = await dlq.list({ limit: 2, cursor: p1.nextCursor! });
    expect(p2.items.map((e) => e.envelope.id)).toEqual(['c', 'd']);

    const p3 = await dlq.list({ limit: 2, cursor: p2.nextCursor! });
    expect(p3.items.map((e) => e.envelope.id)).toEqual(['e']);
    expect(p3.nextCursor).toBeNull();
  });

  it('default page size is 50', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    for (let i = 0; i < 75; i++) {
      await dlq.put(makeEnv(`m-${i}`), { lastError: 'x', failedAtMs: i, totalAttempts: 1 });
    }
    const page = await dlq.list();
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).not.toBeNull();
  });

  it('applies sinceMs filter (inclusive)', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'x', failedAtMs: 3_000, totalAttempts: 1 });
    await dlq.put(makeEnv('c'), { lastError: 'x', failedAtMs: 5_000, totalAttempts: 1 });
    const page = await dlq.list({ sinceMs: 3_000 });
    expect(page.items.map((e) => e.envelope.id)).toEqual(['b', 'c']);
  });

  it('applies failureKindMatches regex filter', async () => {
    const dlq = await buildDLQ();
    const page = await dlq.list({ failureKindMatches: /TimeoutError/ });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].envelope.id).toBe('c');
  });

  it('combines filters', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'TimeoutError: a', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'TimeoutError: b', failedAtMs: 5_000, totalAttempts: 1 });
    await dlq.put(makeEnv('c'), { lastError: 'Other: c',         failedAtMs: 5_000, totalAttempts: 1 });
    const page = await dlq.list({ sinceMs: 3_000, failureKindMatches: /TimeoutError/ });
    expect(page.items.map((e) => e.envelope.id)).toEqual(['b']);
  });
});

describe('InMemoryDeadLetterQueue (T9) — redrive', () => {
  it('re-enqueues and removes on success', async () => {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'y', failedAtMs: 2, totalAttempts: 1 });

    const result = await dlq.redrive(['a']);
    expect(result.redriven).toBe(1);
    expect(result.failed).toEqual([]);
    expect(sink.calls.map((e) => e.id)).toEqual(['a']);
    expect(await dlq.peek('a')).toBeNull();
    expect(await dlq.peek('b')).not.toBeNull();
  });

  it("reports missing ids as 'not-found' in failed list", async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    const result = await dlq.redrive(['nope']);
    expect(result.redriven).toBe(0);
    expect(result.failed).toEqual([{ id: 'nope', reason: 'not-found' }]);
  });

  it('captures sink rejection in failed list and keeps entry', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeFailingSink() });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 1 });
    const result = await dlq.redrive(['a']);
    expect(result.redriven).toBe(0);
    expect(result.failed).toEqual([{ id: 'a', reason: 'source-queue-down' }]);
    expect(await dlq.peek('a')).not.toBeNull();
  });

  it('resetAttempts: rebuilds envelope with attemptCount=0 and drops lastAttemptAtMs', async () => {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 5 });
    await dlq.redrive(['a'], { resetAttempts: true });
    expect(sink.calls).toHaveLength(1);
    expect(sink.calls[0].attemptCount).toBe(0);
    expect(sink.calls[0].lastAttemptAtMs).toBeUndefined();
  });

  it('without resetAttempts: original envelope preserved', async () => {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 5 });
    await dlq.redrive(['a']);
    expect(sink.calls[0].attemptCount).toBe(3); // original makeEnv default
    expect(sink.calls[0].lastAttemptAtMs).toBe(999);
  });

  it('mixed batch: some redriven, some not-found', async () => {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'y', failedAtMs: 2, totalAttempts: 1 });
    const result = await dlq.redrive(['a', 'ghost', 'b']);
    expect(result.redriven).toBe(2);
    expect(result.failed).toEqual([{ id: 'ghost', reason: 'not-found' }]);
    expect(sink.calls.map((e) => e.id).sort()).toEqual(['a', 'b']);
  });
});

describe('InMemoryDeadLetterQueue (T9) — redriveAll', () => {
  async function setup() {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    await dlq.put(makeEnv('a'), { lastError: 'TimeoutError: 1', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'Other: 2',         failedAtMs: 5_000, totalAttempts: 1 });
    await dlq.put(makeEnv('c'), { lastError: 'TimeoutError: 3', failedAtMs: 5_000, totalAttempts: 1 });
    return { sink, dlq };
  }

  it('with no filter: redrives everything (up to limit)', async () => {
    const { sink, dlq } = await setup();
    const result = await dlq.redriveAll();
    expect(result.redriven).toBe(3);
    expect(sink.calls).toHaveLength(3);
  });

  it('honors filter (sinceMs + regex)', async () => {
    const { sink, dlq } = await setup();
    const result = await dlq.redriveAll({
      filter: { sinceMs: 3_000, failureKindMatches: /TimeoutError/ },
    });
    expect(result.redriven).toBe(1);
    expect(sink.calls.map((e) => e.id)).toEqual(['c']);
    expect(await dlq.peek('a')).not.toBeNull();
    expect(await dlq.peek('b')).not.toBeNull();
    expect(await dlq.peek('c')).toBeNull();
  });

  it('caps blast radius via limit', async () => {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    for (let i = 0; i < 10; i++) {
      await dlq.put(makeEnv(`m-${i}`), { lastError: 'x', failedAtMs: i, totalAttempts: 1 });
    }
    const result = await dlq.redriveAll({ limit: 3 });
    expect(result.redriven).toBe(3);
    expect(await dlq.size()).toBe(7);
  });

  it('default limit caps at 100', async () => {
    const sink = makeSink();
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: sink });
    for (let i = 0; i < 150; i++) {
      await dlq.put(makeEnv(`m-${i}`), { lastError: 'x', failedAtMs: i, totalAttempts: 1 });
    }
    const result = await dlq.redriveAll();
    expect(result.redriven).toBe(100);
    expect(await dlq.size()).toBe(50);
  });
});

describe('InMemoryDeadLetterQueue (T9) — purge / purgeAll', () => {
  it('purge counts matched ids; missing is no-op', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'y', failedAtMs: 2, totalAttempts: 1 });
    const result = await dlq.purge(['a', 'ghost']);
    expect(result.purged).toBe(1);
    expect(await dlq.peek('a')).toBeNull();
    expect(await dlq.peek('b')).not.toBeNull();
  });

  it('purgeAll without filter wipes everything', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'x', failedAtMs: 1, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'y', failedAtMs: 2, totalAttempts: 1 });
    const result = await dlq.purgeAll();
    expect(result.purged).toBe(2);
    expect(await dlq.size()).toBe(0);
  });

  it('purgeAll honors filter', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'TimeoutError: x', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'Other: y',          failedAtMs: 2_000, totalAttempts: 1 });
    const result = await dlq.purgeAll({ filter: { failureKindMatches: /TimeoutError/ } });
    expect(result.purged).toBe(1);
    expect(await dlq.peek('a')).toBeNull();
    expect(await dlq.peek('b')).not.toBeNull();
  });

  it('purgeAll honors limit', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    for (let i = 0; i < 5; i++) {
      await dlq.put(makeEnv(`m-${i}`), { lastError: 'x', failedAtMs: i, totalAttempts: 1 });
    }
    const result = await dlq.purgeAll({ limit: 2 });
    expect(result.purged).toBe(2);
    expect(await dlq.size()).toBe(3);
  });
});

describe('InMemoryDeadLetterQueue (T9) — composes with T13 inspector helpers', () => {
  it('DLQEntry satisfies DLQEntryLike via structural typing', async () => {
    const dlq = new InMemoryDeadLetterQueue<JobBody>({ redriveSink: makeSink() });
    await dlq.put(makeEnv('a'), { lastError: 'TimeoutError: a', failedAtMs: 1_000, totalAttempts: 1 });
    await dlq.put(makeEnv('b'), { lastError: 'TimeoutError: b', failedAtMs: 2_000, totalAttempts: 1 });
    await dlq.put(makeEnv('c'), { lastError: 'ValidationError: c', failedAtMs: 3_000, totalAttempts: 1 });
    const page = await dlq.list();
    // T13's aggregateFailures takes anything matching DLQEntryLike. DLQEntry<T> extends it.
    const entries: ReadonlyArray<DLQEntryLike<JobBody>> = page.items as ReadonlyArray<DLQEntry<JobBody>>;
    const summary = aggregateFailures(entries);
    expect(summary.total).toBe(3);
    expect(summary.breakdown[0].errorClass).toBe('TimeoutError');
    expect(summary.breakdown[0].count).toBe(2);
  });
});
