/**
 * Unit tests for `KeyedTimer` — per-key timer with dynamic delay.
 *
 * Uses jest fake timers to advance time deterministically.
 *
 * Covers:
 *   - schedule(): callback fires after delay, key removed from pending after fire
 *   - schedule(): re-scheduling a key cancels the prior timer (latest wins)
 *   - cancel(): stops a scheduled callback
 *   - cancel(): no-op on unknown key
 *   - cancelAll(): clears all timers
 *   - isScheduled(): returns true while pending, false after fire or cancel
 *   - pendingCount: tracks active timers
 *   - callback receives the key as its argument
 */

import { KeyedTimer } from '../../../src/common/KeyedTimer';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('KeyedTimer', () => {
  it('fires the callback after the specified delay', () => {
    const t = new KeyedTimer<string>();
    const fired: string[] = [];
    t.schedule('k1', 500, key => { fired.push(key); });
    expect(fired).toHaveLength(0);
    jest.advanceTimersByTime(500);
    expect(fired).toEqual(['k1']);
  });

  it('passes the key to the callback', () => {
    const t = new KeyedTimer<string>();
    const received: string[] = [];
    t.schedule('hello', 100, key => { received.push(key); });
    jest.advanceTimersByTime(100);
    expect(received).toEqual(['hello']);
  });

  it('does not fire before the delay elapses', () => {
    const t = new KeyedTimer<string>();
    const fired: string[] = [];
    t.schedule('k1', 500, key => { fired.push(key); });
    jest.advanceTimersByTime(499);
    expect(fired).toHaveLength(0);
  });

  it('re-scheduling cancels the prior timer and restarts with new delay', () => {
    const t = new KeyedTimer<string>();
    const fired: string[] = [];
    t.schedule('k1', 500, key => { fired.push(key + '-first'); });
    jest.advanceTimersByTime(300);
    t.schedule('k1', 500, key => { fired.push(key + '-second'); });
    jest.advanceTimersByTime(500);
    // Only the second callback should fire
    expect(fired).toEqual(['k1-second']);
  });

  it('isScheduled() returns true while pending and false after fire', () => {
    const t = new KeyedTimer<string>();
    t.schedule('k1', 200, () => {});
    expect(t.isScheduled('k1')).toBe(true);
    jest.advanceTimersByTime(200);
    expect(t.isScheduled('k1')).toBe(false);
  });

  it('isScheduled() returns false for an unknown key', () => {
    const t = new KeyedTimer<string>();
    expect(t.isScheduled('ghost')).toBe(false);
  });

  it('cancel() prevents the callback from firing', () => {
    const t = new KeyedTimer<string>();
    const fired: string[] = [];
    t.schedule('k1', 200, key => { fired.push(key); });
    t.cancel('k1');
    jest.advanceTimersByTime(200);
    expect(fired).toHaveLength(0);
  });

  it('cancel() marks the key as not scheduled', () => {
    const t = new KeyedTimer<string>();
    t.schedule('k1', 200, () => {});
    t.cancel('k1');
    expect(t.isScheduled('k1')).toBe(false);
  });

  it('cancel() on an unknown key is a no-op', () => {
    const t = new KeyedTimer<string>();
    expect(() => t.cancel('ghost')).not.toThrow();
  });

  it('pendingCount returns the number of active timers', () => {
    const t = new KeyedTimer<string>();
    expect(t.pendingCount).toBe(0);
    t.schedule('a', 100, () => {});
    t.schedule('b', 200, () => {});
    expect(t.pendingCount).toBe(2);
    jest.advanceTimersByTime(100);
    expect(t.pendingCount).toBe(1);
  });

  it('cancelAll() removes every pending timer', () => {
    const t = new KeyedTimer<string>();
    const fired: string[] = [];
    t.schedule('a', 100, key => { fired.push(key); });
    t.schedule('b', 200, key => { fired.push(key); });
    t.cancelAll();
    jest.advanceTimersByTime(300);
    expect(fired).toHaveLength(0);
    expect(t.pendingCount).toBe(0);
  });

  it('works with non-string key types', () => {
    const t = new KeyedTimer<number>();
    const fired: number[] = [];
    t.schedule(42, 100, key => { fired.push(key); });
    jest.advanceTimersByTime(100);
    expect(fired).toEqual([42]);
  });
});
