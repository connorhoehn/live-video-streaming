/**
 * Unit tests for the drain helper (T11 / library-expansion-3).
 *
 * Coverage:
 *   - drain(): pauses the pausable
 *   - drain(): returns kind='drained' when in-flight set empties before timeout
 *   - drain(): returns kind='timed-out' when timeout fires first
 *   - drain(): inflightAtStart / inflightAtEnd / durationMs are accurate
 *   - drain(): default reason='drain'; custom reason flows through to pause
 *   - drain(): pauseOptions.untilMs forwarded to pause
 *   - drain(): clock injection is honored
 *   - drain(): already-empty in-flight set returns immediately as drained
 *   - drain(): already-paused queue: drain still proceeds; pause state
 *     reason is overwritten to drain reason
 */

import {
  InMemoryInflightTracker,
  InMemoryPauseControl,
  drain,
} from '../../../../src/messaging/queue';

describe('drain (T11) — pause behavior', () => {
  it('pauses the pausable when called', async () => {
    const pausable = new InMemoryPauseControl({ now: () => 1_000 });
    const inflight = new InMemoryInflightTracker({ now: () => 1_000 });
    expect(pausable.isPaused()).toBe(false);
    await drain({ pausable, inflight, timeoutMs: 10 });
    expect(pausable.isPaused()).toBe(true);
  });

  it("uses default reason='drain' when none supplied", async () => {
    const pausable = new InMemoryPauseControl({ now: () => 1_000 });
    const inflight = new InMemoryInflightTracker({ now: () => 1_000 });
    await drain({ pausable, inflight, timeoutMs: 10 });
    expect(pausable.getPauseState()?.reason).toBe('drain');
  });

  it('honors a custom reason', async () => {
    const pausable = new InMemoryPauseControl({ now: () => 1_000 });
    const inflight = new InMemoryInflightTracker({ now: () => 1_000 });
    await drain({
      pausable,
      inflight,
      timeoutMs: 10,
      reason: 'preStop',
    });
    expect(pausable.getPauseState()?.reason).toBe('preStop');
  });

  it('forwards pauseOptions.untilMs to the pause call', async () => {
    const pausable = new InMemoryPauseControl({ now: () => 1_000 });
    const inflight = new InMemoryInflightTracker({ now: () => 1_000 });
    await drain({
      pausable,
      inflight,
      timeoutMs: 10,
      pauseOptions: { untilMs: 9_000 },
    });
    expect(pausable.getPauseState()?.untilMs).toBe(9_000);
  });

  it('overwrites an existing pause state with the drain reason', async () => {
    const pausable = new InMemoryPauseControl({ now: () => 1_000 });
    const inflight = new InMemoryInflightTracker({ now: () => 1_000 });
    pausable.pause({ reason: 'incident-7' });
    await drain({ pausable, inflight, timeoutMs: 10, reason: 'preStop' });
    expect(pausable.getPauseState()?.reason).toBe('preStop');
  });
});

describe('drain (T11) — drained outcome', () => {
  it('returns drained when in-flight set empties before timeout', async () => {
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    inflight.add('a');
    inflight.add('b');

    const promise = drain({ pausable, inflight, timeoutMs: 100 });
    setTimeout(() => {
      inflight.remove('a');
      inflight.remove('b');
    }, 5);
    const result = await promise;

    expect(result.kind).toBe('drained');
    expect(result.inflightAtStart).toBe(2);
    expect(result.inflightAtEnd).toBe(0);
  });

  it('returns drained immediately when set is already empty', async () => {
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    const result = await drain({ pausable, inflight, timeoutMs: 50 });
    expect(result.kind).toBe('drained');
    expect(result.inflightAtStart).toBe(0);
    expect(result.inflightAtEnd).toBe(0);
  });

  it('durationMs reflects injected clock for drained path', async () => {
    let now = 1_000;
    const pausable = new InMemoryPauseControl({ now: () => now });
    const inflight = new InMemoryInflightTracker({ now: () => now });
    inflight.add('a');

    const promise = drain({
      pausable,
      inflight,
      timeoutMs: 100,
      now: () => now,
    });
    setTimeout(() => {
      now = 1_012;
      inflight.remove('a');
    }, 5);
    const result = await promise;

    expect(result.kind).toBe('drained');
    expect(result.durationMs).toBe(12);
  });
});

describe('drain (T11) — timed-out outcome', () => {
  it('returns timed-out when set never drains', async () => {
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    inflight.add('a');
    inflight.add('b');

    const result = await drain({ pausable, inflight, timeoutMs: 20 });
    expect(result.kind).toBe('timed-out');
    expect(result.inflightAtStart).toBe(2);
    expect(result.inflightAtEnd).toBe(2);
  });

  it('reports partial progress on inflightAtEnd when some leases drain', async () => {
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    inflight.add('a');
    inflight.add('b');
    inflight.add('c');

    const promise = drain({ pausable, inflight, timeoutMs: 20 });
    setTimeout(() => inflight.remove('a'), 5);
    const result = await promise;

    expect(result.kind).toBe('timed-out');
    expect(result.inflightAtStart).toBe(3);
    expect(result.inflightAtEnd).toBe(2);
  });
});

describe('drain (T11) — clock injection', () => {
  it("uses Date.now by default when 'now' option not passed", async () => {
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    const result = await drain({ pausable, inflight, timeoutMs: 10 });
    expect(result.kind).toBe('drained');
    expect(typeof result.durationMs).toBe('number');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('passes the clock through to pause atMs', async () => {
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    await drain({
      pausable,
      inflight,
      timeoutMs: 10,
      now: () => 4_242,
    });
    expect(pausable.getPauseState()?.atMs).toBe(4_242);
  });
});

describe('drain (T11) — Drainable contract shape', () => {
  it('typecheck: a thin wrapper can implement Drainable using drain()', async () => {
    // Smoke test that the helper composes into a Drainable-shaped
    // object — the consumer pattern that the docs will show.
    const pausable = new InMemoryPauseControl();
    const inflight = new InMemoryInflightTracker();
    inflight.add('x');

    const queue = {
      drain: (opts: { timeoutMs: number }) =>
        drain({ pausable, inflight, timeoutMs: opts.timeoutMs }),
    };

    setTimeout(() => inflight.remove('x'), 5);
    const result = await queue.drain({ timeoutMs: 100 });
    expect(result.kind).toBe('drained');
  });
});
