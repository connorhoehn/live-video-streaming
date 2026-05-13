/**
 * Unit tests for `KeyedTimer<K>` — the per-key dynamic-delay timer
 * primitive that nine ad-hoc `Map<K, NodeJS.Timeout>` sites consolidate
 * onto (hub#149).
 */

import { KeyedTimer } from '../../../src/common/KeyedTimer';

describe('KeyedTimer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('fires the callback after the per-key delay', () => {
    const t = new KeyedTimer<string>();
    const cb = jest.fn();
    t.schedule('a', 100, cb);
    expect(cb).not.toHaveBeenCalled();
    jest.advanceTimersByTime(99);
    expect(cb).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith('a');
  });

  it('different keys fire on their own delays', () => {
    const t = new KeyedTimer<string>();
    const cb = jest.fn();
    t.schedule('short', 50, cb);
    t.schedule('long', 200, cb);
    jest.advanceTimersByTime(50);
    expect(cb).toHaveBeenCalledWith('short');
    expect(cb).not.toHaveBeenCalledWith('long');
    jest.advanceTimersByTime(150);
    expect(cb).toHaveBeenCalledWith('long');
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('rescheduling the same key cancels the prior timer (most-recent-wins)', () => {
    const t = new KeyedTimer<string>();
    const first = jest.fn();
    const second = jest.fn();
    t.schedule('a', 100, first);
    t.schedule('a', 200, second);
    jest.advanceTimersByTime(100);
    expect(first).not.toHaveBeenCalled();
    jest.advanceTimersByTime(100);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('cancel(key) prevents the callback from firing', () => {
    const t = new KeyedTimer<string>();
    const cb = jest.fn();
    t.schedule('a', 100, cb);
    t.cancel('a');
    jest.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
  });

  it('cancel(key) is a no-op for an unscheduled key', () => {
    const t = new KeyedTimer<string>();
    expect(() => t.cancel('nonexistent')).not.toThrow();
  });

  it('cancelAll() drops every pending timer', () => {
    const t = new KeyedTimer<string>();
    const cb = jest.fn();
    t.schedule('a', 100, cb);
    t.schedule('b', 200, cb);
    t.schedule('c', 300, cb);
    expect(t.pendingCount).toBe(3);
    t.cancelAll();
    expect(t.pendingCount).toBe(0);
    jest.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
  });

  it('isScheduled tracks active timers', () => {
    const t = new KeyedTimer<string>();
    expect(t.isScheduled('a')).toBe(false);
    t.schedule('a', 100, () => {});
    expect(t.isScheduled('a')).toBe(true);
    jest.advanceTimersByTime(100);
    expect(t.isScheduled('a')).toBe(false);
  });

  it('pendingCount reflects active timers', () => {
    const t = new KeyedTimer<string>();
    expect(t.pendingCount).toBe(0);
    t.schedule('a', 100, () => {});
    t.schedule('b', 100, () => {});
    expect(t.pendingCount).toBe(2);
    t.cancel('a');
    expect(t.pendingCount).toBe(1);
  });

  it('the callback receives the original key', () => {
    const t = new KeyedTimer<string>();
    const cb = jest.fn();
    t.schedule('payload-key', 50, cb);
    jest.advanceTimersByTime(50);
    expect(cb).toHaveBeenCalledWith('payload-key');
  });

  it('supports non-string key types', () => {
    const t = new KeyedTimer<number>();
    const cb = jest.fn();
    t.schedule(42, 100, cb);
    jest.advanceTimersByTime(100);
    expect(cb).toHaveBeenCalledWith(42);
  });

  it('removes the entry from the map after the timer fires', () => {
    const t = new KeyedTimer<string>();
    t.schedule('a', 100, () => {});
    expect(t.pendingCount).toBe(1);
    jest.advanceTimersByTime(100);
    expect(t.pendingCount).toBe(0);
  });
});
