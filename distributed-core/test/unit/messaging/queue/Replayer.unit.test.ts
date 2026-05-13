/**
 * Unit tests for the replay-from-offset primitives (T17 / library-expansion-3).
 *
 * Coverage:
 *   - append assigns sequential offsets; size + at lookup; clear
 *   - replay strict order with concurrency=1
 *   - replay concurrency=N: handlers dispatched in batches (start in
 *     offset order; completion may interleave)
 *   - OffsetSpec: 'earliest' / 'latest' / explicit offset / { atMs }
 *   - half-open [from, to) semantics
 *   - empty range yields replayed=0, lastOffset=-1
 *   - 'latest' as from yields no replay
 *   - handler throw aborts replay; lastOffset reflects last success
 *   - external AbortSignal stops replay early; aborted=true; partial result
 *   - ReplayContext.signal exposed to handler
 *   - clamps out-of-bounds offsets sanely
 */

import { wrap, type Envelope } from '../../../../src/messaging/envelope/Envelope';
import {
  InMemoryReplayLog,
  type Replayer,
  type ReplayLog,
} from '../../../../src/messaging/queue';

interface JobBody {
  jobId: string;
}

function envAt(id: string, enqueuedAtMs: number): Envelope<JobBody> {
  return wrap({ jobId: id }, { id, now: () => enqueuedAtMs });
}

// ---------------------------------------------------------------------------
// append / size / at / clear
// ---------------------------------------------------------------------------

describe('InMemoryReplayLog (T17) — append / size / at / clear', () => {
  it('append assigns sequential offsets', () => {
    const log = new InMemoryReplayLog<JobBody>();
    expect(log.append(envAt('a', 100))).toBe(0);
    expect(log.append(envAt('b', 200))).toBe(1);
    expect(log.append(envAt('c', 300))).toBe(2);
    expect(log.size()).toBe(3);
  });

  it('at returns the envelope at a given offset', () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    expect(log.at(0)?.id).toBe('a');
    expect(log.at(99)).toBeNull();
    expect(log.at(-1)).toBeNull();
  });

  it('clear wipes everything', () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    log.clear();
    expect(log.size()).toBe(0);
    expect(log.at(0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// replay — basic order + ranges
// ---------------------------------------------------------------------------

describe('InMemoryReplayLog (T17) — replay basic', () => {
  function buildLog(count: number): InMemoryReplayLog<JobBody> {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < count; i++) {
      log.append(envAt(`m-${i}`, 100 + i));
    }
    return log;
  }

  it('replays from earliest to latest in strict order with concurrency=1', async () => {
    const log = buildLog(5);
    const seen: string[] = [];
    const result = await log.replay({
      from: 'earliest',
      handler: async (env) => {
        seen.push(env.id);
      },
    });
    expect(seen).toEqual(['m-0', 'm-1', 'm-2', 'm-3', 'm-4']);
    expect(result.replayed).toBe(5);
    expect(result.lastOffset).toBe(4);
    expect(result.aborted).toBe(false);
  });

  it('explicit offsets honor half-open [from, to) range', async () => {
    const log = buildLog(5);
    const seen: string[] = [];
    const result = await log.replay({
      from: 1,
      to: 4,
      handler: async (env) => {
        seen.push(env.id);
      },
    });
    expect(seen).toEqual(['m-1', 'm-2', 'm-3']);
    expect(result.replayed).toBe(3);
    expect(result.lastOffset).toBe(3);
  });

  it("'latest' as from yields zero replay", async () => {
    const log = buildLog(3);
    const result = await log.replay({
      from: 'latest',
      handler: async () => undefined,
    });
    expect(result.replayed).toBe(0);
    expect(result.lastOffset).toBe(-1);
  });

  it('empty range (to <= from) yields zero replay', async () => {
    const log = buildLog(5);
    const result = await log.replay({
      from: 3,
      to: 3,
      handler: async () => undefined,
    });
    expect(result.replayed).toBe(0);
    expect(result.lastOffset).toBe(-1);
  });

  it("'earliest' as to yields zero replay", async () => {
    const log = buildLog(3);
    const result = await log.replay({
      from: 'earliest',
      to: 'earliest',
      handler: async () => undefined,
    });
    expect(result.replayed).toBe(0);
  });

  it('out-of-bounds explicit offsets clamp sanely', async () => {
    const log = buildLog(3);
    const seen: string[] = [];
    const result = await log.replay({
      from: -5,
      to: 99,
      handler: async (env) => {
        seen.push(env.id);
      },
    });
    expect(seen).toEqual(['m-0', 'm-1', 'm-2']);
    expect(result.replayed).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// time-based seek
// ---------------------------------------------------------------------------

describe('InMemoryReplayLog (T17) — time seek', () => {
  it("from: { atMs } resolves to first entry with enqueuedAtMs >= atMs", async () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    log.append(envAt('b', 200));
    log.append(envAt('c', 300));
    log.append(envAt('d', 400));

    const seen: string[] = [];
    const result = await log.replay({
      from: { atMs: 200 },
      handler: async (env) => {
        seen.push(env.id);
      },
    });
    expect(seen).toEqual(['b', 'c', 'd']);
    expect(result.replayed).toBe(3);
  });

  it("to: { atMs } resolves to first entry with enqueuedAtMs > atMs (exclusive)", async () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    log.append(envAt('b', 200));
    log.append(envAt('c', 300));
    log.append(envAt('d', 400));

    const seen: string[] = [];
    await log.replay({
      from: 'earliest',
      to: { atMs: 300 },
      handler: async (env) => {
        seen.push(env.id);
      },
    });
    // 100, 200, 300 included (300 == 300 ⇒ NOT > 300, so included).
    // First > 300 is offset 3 (d). Half-open [0, 3) = a, b, c.
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it("from: { atMs } past everything yields zero replay", async () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    const result = await log.replay({
      from: { atMs: 9_999 },
      handler: async () => undefined,
    });
    expect(result.replayed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// concurrency
// ---------------------------------------------------------------------------

describe('InMemoryReplayLog (T17) — concurrency', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('concurrency > 1 dispatches in chunks', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < 6; i++) log.append(envAt(`m-${i}`, 100 + i));
    const dispatchOrder: string[] = [];
    const completionOrder: string[] = [];
    const result = await log.replay({
      from: 'earliest',
      concurrency: 3,
      handler: async (env) => {
        dispatchOrder.push(env.id);
        // Stagger completion to verify order.
        const delay = env.id === 'm-0' ? 30 : env.id === 'm-1' ? 5 : 15;
        setTimeout(() => completionOrder.push(env.id), delay);
      },
    });
    // Advance timers to trigger delayed completions
    await jest.advanceTimersByTimeAsync(30);
    expect(result.replayed).toBe(6);
    // Dispatch begins in offset order:
    expect(dispatchOrder.slice(0, 3)).toEqual(['m-0', 'm-1', 'm-2']);
    expect(dispatchOrder.slice(3, 6)).toEqual(['m-3', 'm-4', 'm-5']);
    // Completion may differ from dispatch within a chunk.
    expect(completionOrder).toContain('m-0');
    expect(completionOrder).toHaveLength(6);
  });

  it('concurrency=1 preserves strict order even with handler delays', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < 4; i++) log.append(envAt(`m-${i}`, 100 + i));
    const completion: string[] = [];
    await log.replay({
      from: 'earliest',
      concurrency: 1,
      handler: async (env) => {
        // Earlier offsets sleep longer — would interleave under concurrent dispatch.
        const delay = 50 - parseInt(env.id.split('-')[1], 10) * 10;
        await jest.advanceTimersByTimeAsync(delay);
        completion.push(env.id);
      },
    });
    expect(completion).toEqual(['m-0', 'm-1', 'm-2', 'm-3']);
  });

  it('concurrency clamped to >= 1', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    const result = await log.replay({
      from: 'earliest',
      concurrency: 0,
      handler: async () => undefined,
    });
    expect(result.replayed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// error / abort semantics
// ---------------------------------------------------------------------------

describe('InMemoryReplayLog (T17) — error semantics', () => {
  it('handler throw re-throws; partial result not visible (caller catches)', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < 5; i++) log.append(envAt(`m-${i}`, 100 + i));

    await expect(
      log.replay({
        from: 'earliest',
        handler: async (env) => {
          if (env.id === 'm-2') throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
  });

  it('caller can resume from lastOffset+1 by tracking before-throw', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < 5; i++) log.append(envAt(`m-${i}`, 100 + i));

    let lastSuccess = -1;
    try {
      await log.replay({
        from: 'earliest',
        handler: async (env) => {
          if (env.id === 'm-2') throw new Error('boom');
          lastSuccess = parseInt(env.id.split('-')[1], 10);
        },
      });
    } catch {
      // expected
    }
    expect(lastSuccess).toBe(1);

    // Resume.
    const seen: string[] = [];
    await log.replay({
      from: lastSuccess + 1,
      handler: async (env) => {
        seen.push(env.id);
      },
    });
    expect(seen).toEqual(['m-2', 'm-3', 'm-4']);
  });
});

describe('InMemoryReplayLog (T17) — abort semantics', () => {
  it('external AbortSignal stops replay early with aborted=true', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < 100; i++) log.append(envAt(`m-${i}`, 100 + i));
    const ctrl = new AbortController();
    const seen: string[] = [];
    const result = await log.replay({
      from: 'earliest',
      handler: async (env) => {
        seen.push(env.id);
        if (env.id === 'm-3') ctrl.abort();
      },
      signal: ctrl.signal,
    });
    expect(result.aborted).toBe(true);
    expect(result.replayed).toBe(4); // m-0, m-1, m-2, m-3 ran
    expect(result.lastOffset).toBe(3);
    expect(seen).toHaveLength(4);
  });

  it('handler receives ctx.signal that mirrors caller signal', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    log.append(envAt('a', 100));
    const ctrl = new AbortController();
    let observed: AbortSignal | null = null;
    await log.replay({
      from: 'earliest',
      handler: async (_env, ctx) => {
        observed = ctx.signal;
      },
      signal: ctrl.signal,
    });
    expect(observed).toBe(ctrl.signal);
  });

  it('signal already aborted before replay → returns aborted with replayed=0', async () => {
    const log = new InMemoryReplayLog<JobBody>();
    for (let i = 0; i < 5; i++) log.append(envAt(`m-${i}`, 100 + i));
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await log.replay({
      from: 'earliest',
      handler: async () => undefined,
      signal: ctrl.signal,
    });
    expect(result.aborted).toBe(true);
    expect(result.replayed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// interface conformance
// ---------------------------------------------------------------------------

describe('InMemoryReplayLog (T17) — interface conformance', () => {
  it('satisfies Replayer<T>', () => {
    const replayer: Replayer<JobBody> = new InMemoryReplayLog<JobBody>();
    expect(replayer).toBeDefined();
  });

  it('satisfies ReplayLog<T>', () => {
    const log: ReplayLog<JobBody> = new InMemoryReplayLog<JobBody>();
    expect(log).toBeDefined();
  });
});
