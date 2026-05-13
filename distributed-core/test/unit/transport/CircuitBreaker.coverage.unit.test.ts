/**
 * Coverage-gap tests for CircuitBreaker (src/transport/CircuitBreaker.ts).
 * Targets uncovered lines: 80-82, 89, 119, 141-143, 165-168, 194,
 * 203, 207-209, 231-232, 247-248, 288, 325-326, 358-360.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CircuitBreaker, CircuitState } from '../../../src/transport/CircuitBreaker';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBreaker(overrides: Record<string, unknown> = {}): CircuitBreaker {
  return new CircuitBreaker({
    failureThreshold: 3,
    successThreshold: 2,
    timeout: 500,
    resetTimeout: 100,
    halfOpenMaxCalls: 2,
    enableLogging: false,
    name: 'test-cb',
    ...overrides,
  });
}

async function tripBreaker(cb: CircuitBreaker, count = 3): Promise<void> {
  for (let i = 0; i < count; i++) {
    await cb.execute(async () => { throw new Error('fail'); }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Half-open limit exceeded (lines 80-82)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — half-open limit exceeded', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('rejects calls once halfOpenMaxCalls is reached', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 1 });

    // Trip to OPEN
    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Advance past resetTimeout to reach HALF_OPEN
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    // First call is allowed (consumes the single slot)
    const p1 = cb.execute(async () => 'ok');
    // halfOpenCalls is now 1, which equals halfOpenMaxCalls
    // The next call should be rejected with half-open-limit
    await expect(cb.execute(async () => 'nope'))
      .rejects.toThrow(/half-open limit exceeded/);

    // Clean up first promise
    await p1;
    cb.destroy();
  });

  it('emits call-rejected with reason half-open-limit', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 1 });

    await tripBreaker(cb);
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    // Consume the single slot
    const p = cb.execute(async () => 'slot-used');
    await p;

    const rejected = vi.fn();
    cb.on('call-rejected', rejected);

    await expect(cb.execute(async () => 'x')).rejects.toThrow(/half-open limit exceeded/);
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'half-open-limit' })
    );

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// Half-open call counting (line 89)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — half-open call counting', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('increments halfOpenCalls in HALF_OPEN state', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 5 });

    await tripBreaker(cb);
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await cb.execute(async () => 'ok');
    expect(cb.getStats().halfOpenCalls).toBe(1);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// Timeout (line 119)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — timeout protection', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('rejects when function exceeds timeout', async () => {
    const cb = makeBreaker({ timeout: 50 });

    const slowFn = () => new Promise<string>((resolve) => {
      setTimeout(() => resolve('late'), 200);
    });

    const promise = cb.execute(slowFn);
    vi.advanceTimersByTime(60);

    await expect(promise).rejects.toThrow(/call timeout/);
    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// Half-open success threshold -> CLOSED (lines 141-143)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — half-open success threshold transitions to CLOSED', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('transitions from HALF_OPEN to CLOSED after successThreshold', async () => {
    const cb = makeBreaker({ successThreshold: 2, halfOpenMaxCalls: 5 });

    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await cb.execute(async () => 'ok1');
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await cb.execute(async () => 'ok2');
    expect(cb.getState()).toBe(CircuitState.CLOSED);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// Half-open failure -> back to OPEN (lines 165-168)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — half-open failure transitions back to OPEN', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('transitions from HALF_OPEN to OPEN on any failure', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 5 });

    await tripBreaker(cb);
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await cb.execute(async () => { throw new Error('boom'); }).catch(() => {});
    expect(cb.getState()).toBe(CircuitState.OPEN);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// halfOpenCalls reset when leaving HALF_OPEN (line 194)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — halfOpenCalls reset on state exit', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('resets halfOpenCalls when transitioning away from HALF_OPEN', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 5, successThreshold: 2 });

    await tripBreaker(cb);
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await cb.execute(async () => 'ok');
    expect(cb.getStats().halfOpenCalls).toBe(1);

    await cb.execute(async () => 'ok2');
    // Now back to CLOSED; halfOpenCalls should be reset
    expect(cb.getState()).toBe(CircuitState.CLOSED);
    expect(cb.getStats().halfOpenCalls).toBe(0);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// scheduleReset clears existing timer (line 203)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — scheduleReset clears existing timer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('clears previous timer when scheduling a new reset', async () => {
    const cb = makeBreaker({ resetTimeout: 100, halfOpenMaxCalls: 5 });

    // First trip: schedules a reset timer
    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Advance partway (not enough to trigger first timer)
    vi.advanceTimersByTime(50);

    // Transition to HALF_OPEN -> fail again -> re-schedules reset (clearing old timer)
    vi.advanceTimersByTime(60); // total 110ms, triggers first reset
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    // Fail in HALF_OPEN to go back to OPEN and schedule new reset (line 203 hit)
    await cb.execute(async () => { throw new Error('fail again'); }).catch(() => {});
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Now the second timer should fire after another resetTimeout
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// Reset timer fires: OPEN -> HALF_OPEN (lines 207-209)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — reset timer transitions OPEN to HALF_OPEN', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('automatically transitions to HALF_OPEN after resetTimeout', async () => {
    const cb = makeBreaker({ resetTimeout: 100 });

    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    vi.advanceTimersByTime(110);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// reset() clears resetTimer (lines 231-232)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — reset() clears pending resetTimer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('clears the pending timer on manual reset', async () => {
    const cb = makeBreaker({ resetTimeout: 200 });

    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Manual reset clears timer and sets state to CLOSED
    cb.reset();
    expect(cb.getState()).toBe(CircuitState.CLOSED);

    // Advancing timers should NOT cause transition to HALF_OPEN
    vi.advanceTimersByTime(300);
    expect(cb.getState()).toBe(CircuitState.CLOSED);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// forceOpen() clears resetTimer (lines 247-248)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — forceOpen() clears existing resetTimer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('clears the pending timer when forcing open', async () => {
    const cb = makeBreaker({ resetTimeout: 100 });

    // Trip to get a reset timer scheduled
    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Force open again (should clear existing timer, lines 247-248)
    cb.forceOpen();
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // The old timer should not fire (no transition to HALF_OPEN)
    vi.advanceTimersByTime(200);
    // Since forceOpen does NOT schedule a new reset, state stays OPEN
    expect(cb.getState()).toBe(CircuitState.OPEN);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// isCallAllowed in HALF_OPEN (line 288)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — isCallAllowed in HALF_OPEN', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns true when halfOpenCalls < halfOpenMaxCalls', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 2 });

    await tripBreaker(cb);
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    expect(cb.isCallAllowed()).toBe(true);

    cb.destroy();
  });

  it('returns false when halfOpenCalls >= halfOpenMaxCalls', async () => {
    const cb = makeBreaker({ halfOpenMaxCalls: 1 });

    await tripBreaker(cb);
    vi.advanceTimersByTime(150);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    // Consume the single slot
    await cb.execute(async () => 'ok');
    expect(cb.isCallAllowed()).toBe(false);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// getTimeUntilReset (lines 325-326)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — getTimeUntilReset', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns 0 when not in OPEN state', () => {
    const cb = makeBreaker();
    expect(cb.getTimeUntilReset()).toBe(0);
    cb.destroy();
  });

  it('returns remaining time when in OPEN state', async () => {
    const cb = makeBreaker({ resetTimeout: 1000 });

    await tripBreaker(cb);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Advance 300ms into the 1000ms reset window
    vi.advanceTimersByTime(300);
    const remaining = cb.getTimeUntilReset();
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(700);

    cb.destroy();
  });
});

// ---------------------------------------------------------------------------
// updateOptions (lines 358-360)
// ---------------------------------------------------------------------------

describe('CircuitBreaker — updateOptions', () => {
  it('updates options and emits options-updated event', () => {
    const cb = makeBreaker({ failureThreshold: 3 });

    const updated = vi.fn();
    cb.on('options-updated', updated);

    cb.updateOptions({ failureThreshold: 10, name: 'renamed' });

    expect(updated).toHaveBeenCalledTimes(1);
    expect(updated).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ failureThreshold: 10, name: 'renamed' })
      })
    );

    cb.destroy();
  });
});
