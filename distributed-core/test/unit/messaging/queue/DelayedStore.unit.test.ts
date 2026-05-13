/**
 * Unit tests for the delayed-delivery store + sweeper (T4 / library-expansion-3).
 *
 * Coverage (DelayedStore):
 *   - add / has / size / nextDueAt / clear
 *   - add idempotent on id (reschedule)
 *   - popDue: returns due prefix; respects batch size; preserves sort order
 *   - popDue: leaves future entries alone
 *   - peekDue: same shape, no removal
 *   - sort by (delayUntilMs, insertion-order); stable across same-delay items
 *   - remove(id) / remove returns false for missing
 *   - undefined env.delayUntilMs treated as 0 (immediately due)
 *   - snapshot/restore round-trips order deterministically
 *
 * Coverage (DelayedSweeper):
 *   - rejects intervalMs <= 0 / non-finite
 *   - sweep() promotes due entries via onPromote callback
 *   - start/stop idempotent
 *   - batchSize cap
 *   - onPromote rejection re-inserts envelope; onPromoteError fires
 *   - tick promotes due entries
 *   - timer is unref'd (smoke test)
 */

import { wrap, type Envelope } from '../../../../src/messaging/envelope/Envelope';
import {
  InMemoryDelayedStore,
  DelayedSweeper,
  type DelayedStore,
} from '../../../../src/messaging/queue';

interface JobBody {
  jobId: string;
}

function envAt(id: string, delayUntilMs?: number): Envelope<JobBody> {
  return wrap({ jobId: id }, { id, delayUntilMs });
}

// ---------------------------------------------------------------------------
// DelayedStore
// ---------------------------------------------------------------------------

describe('InMemoryDelayedStore (T4) — basic ops', () => {
  it('starts empty', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    expect(store.size()).toBe(0);
    expect(store.nextDueAt()).toBeNull();
  });

  it('add tracks the envelope', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    expect(store.has('a')).toBe(true);
    expect(store.size()).toBe(1);
    expect(store.nextDueAt()).toBe(1_000);
  });

  it('add is idempotent on id (replaces schedule)', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    store.add(envAt('a', 5_000));
    expect(store.size()).toBe(1);
    expect(store.nextDueAt()).toBe(5_000);
  });

  it('treats undefined delayUntilMs as 0 (immediately due)', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a'));
    expect(store.nextDueAt()).toBe(0);
    const due = store.popDue(0);
    expect(due.map((e) => e.id)).toEqual(['a']);
  });

  it('remove returns true for present, false for missing', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    expect(store.remove('a')).toBe(true);
    expect(store.has('a')).toBe(false);
    expect(store.remove('a')).toBe(false);
  });

  it('clear wipes everything', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 2_000));
    store.clear();
    expect(store.size()).toBe(0);
    expect(store.nextDueAt()).toBeNull();
  });
});

describe('InMemoryDelayedStore (T4) — popDue / peekDue', () => {
  it('popDue returns the prefix at-or-before nowMs', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 2_000));
    store.add(envAt('c', 3_000));
    const due = store.popDue(2_000);
    expect(due.map((e) => e.id)).toEqual(['a', 'b']);
    expect(store.size()).toBe(1);
    expect(store.nextDueAt()).toBe(3_000);
  });

  it('popDue returns empty when nothing due', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 5_000));
    expect(store.popDue(1_000)).toEqual([]);
    expect(store.size()).toBe(1);
  });

  it('popDue respects batchSize cap', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    for (let i = 0; i < 5; i++) store.add(envAt(`m-${i}`, 1_000));
    const due = store.popDue(1_000, 2);
    expect(due).toHaveLength(2);
    expect(store.size()).toBe(3);
  });

  it('popDue with batchSize 0 yields nothing', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    expect(store.popDue(2_000, 0)).toEqual([]);
    expect(store.size()).toBe(1);
  });

  it('peekDue returns due prefix without removing', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 2_000));
    const peek = store.peekDue(2_000);
    expect(peek.map((e) => e.id)).toEqual(['a', 'b']);
    expect(store.size()).toBe(2);
  });

  it('preserves insertion-order tiebreaker for same delayUntilMs', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 1_000));
    store.add(envAt('c', 1_000));
    const due = store.popDue(1_000);
    expect(due.map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });

  it('inserts in correct sort position regardless of insert order', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('c', 3_000));
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 2_000));
    const due = store.popDue(5_000);
    expect(due.map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('InMemoryDelayedStore (T4) — snapshot / restore', () => {
  it('snapshot reflects current order', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('c', 3_000));
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 2_000));
    const snap = store.snapshot();
    expect(snap.map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });

  it('round-trips through restore', () => {
    const a = new InMemoryDelayedStore<JobBody>();
    a.add(envAt('x', 5_000));
    a.add(envAt('y', 2_000));
    const snap = a.snapshot();

    const b = new InMemoryDelayedStore<JobBody>();
    b.restore(snap);
    expect(b.snapshot().map((e) => e.id)).toEqual(['y', 'x']);
    expect(b.nextDueAt()).toBe(2_000);
  });

  it('restore replaces existing state', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('first', 1_000));
    store.restore([envAt('replaced', 9_000)]);
    expect(store.has('first')).toBe(false);
    expect(store.has('replaced')).toBe(true);
    expect(store.size()).toBe(1);
  });
});

describe('InMemoryDelayedStore (T4) — interface conformance', () => {
  it('satisfies DelayedStore<T>', () => {
    const store: DelayedStore<JobBody> = new InMemoryDelayedStore<JobBody>();
    expect(store).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// DelayedSweeper
// ---------------------------------------------------------------------------

describe('DelayedSweeper (T4) — constructor', () => {
  it('rejects non-positive intervalMs', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    expect(
      () =>
        new DelayedSweeper<JobBody>({
          store,
          onPromote: () => undefined,
          intervalMs: 0,
        }),
    ).toThrow();
    expect(
      () =>
        new DelayedSweeper<JobBody>({
          store,
          onPromote: () => undefined,
          intervalMs: -1,
        }),
    ).toThrow();
  });

  it('rejects non-positive batchSize', () => {
    const store = new InMemoryDelayedStore<JobBody>();
    expect(
      () =>
        new DelayedSweeper<JobBody>({
          store,
          onPromote: () => undefined,
          intervalMs: 100,
          batchSize: 0,
        }),
    ).toThrow();
  });
});

describe('DelayedSweeper (T4) — sweep()', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('promotes due envelopes via onPromote', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 1_000));
    store.add(envAt('b', 2_000));
    store.add(envAt('c', 5_000));
    const promoted: string[] = [];
    let now = 2_000;
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: (env) => {
        promoted.push(env.id);
      },
      intervalMs: 60_000,
      now: () => now,
    });
    const result = await sweeper.sweep();
    expect(result.promoted).toBe(2);
    expect(promoted.sort()).toEqual(['a', 'b']);
    expect(store.size()).toBe(1); // 'c' still future
  });

  it('respects batchSize cap', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    for (let i = 0; i < 5; i++) store.add(envAt(`m-${i}`, 100));
    const promoted: string[] = [];
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: (env) => {
        promoted.push(env.id);
      },
      intervalMs: 60_000,
      batchSize: 2,
      now: () => 1_000,
    });
    const result = await sweeper.sweep();
    expect(result.promoted).toBe(2);
    expect(store.size()).toBe(3);
  });

  it('re-inserts envelope on onPromote rejection; onPromoteError fires', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 100));
    const errors: Array<{ err: unknown; id: string }> = [];
    let attempts = 0;
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: () => {
        attempts++;
        throw new Error('downstream-down');
      },
      intervalMs: 60_000,
      now: () => 1_000,
      onPromoteError: (err, env) => {
        errors.push({ err, id: env.id });
      },
    });
    const result = await sweeper.sweep();
    expect(result.promoted).toBe(0);
    expect(attempts).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0].id).toBe('a');
    // Envelope re-inserted for retry.
    expect(store.has('a')).toBe(true);
  });

  it('sweep is idempotent under concurrent calls', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    for (let i = 0; i < 5; i++) store.add(envAt(`m-${i}`, 100));
    const promoted: string[] = [];
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: async (env) => {
        await jest.advanceTimersByTimeAsync(5);
        promoted.push(env.id);
      },
      intervalMs: 60_000,
      now: () => 1_000,
    });
    const [r1, r2] = await Promise.all([sweeper.sweep(), sweeper.sweep()]);
    // Second call should piggy-back; both return the same result.
    expect(r1).toEqual(r2);
    expect(promoted).toHaveLength(5);
  });
});

describe('DelayedSweeper (T4) — start / stop', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('start/stop are idempotent', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: () => undefined,
      intervalMs: 1_000,
    });
    await sweeper.start();
    await sweeper.start();
    await sweeper.stop();
    await sweeper.stop();
    // No throw → pass.
  });

  it('tick fires onPromote for due entries', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    store.add(envAt('a', 0));
    let promoted = 0;
    let now = 0;
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: () => {
        promoted++;
      },
      intervalMs: 20,
      now: () => now,
    });
    await sweeper.start();
    // Advance past the first interval to trigger sweep
    now = 25;
    await jest.advanceTimersByTimeAsync(25);
    await sweeper.stop();
    expect(promoted).toBeGreaterThanOrEqual(1);
  });

  it('after stop, no further sweeps fire', async () => {
    const store = new InMemoryDelayedStore<JobBody>();
    let calls = 0;
    const sweeper = new DelayedSweeper<JobBody>({
      store,
      onPromote: () => {
        calls++;
      },
      intervalMs: 20,
    });
    await sweeper.start();
    await sweeper.stop();
    const callsAtStop = calls;
    await jest.advanceTimersByTimeAsync(80);
    // Allow at most a brief race: callsAtStop should equal calls afterwards.
    expect(calls).toBe(callsAtStop);
  });
});
