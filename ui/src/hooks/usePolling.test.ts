import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePolling } from './usePolling';

describe('usePolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts in loading state with no data or error', () => {
    const fn = vi.fn().mockResolvedValue('value');
    const { result } = renderHook(() => usePolling(fn, 5000));
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('populates data and clears loading after a successful fetch', async () => {
    const fn = vi.fn().mockResolvedValue({ x: 1 });
    const { result } = renderHook(() => usePolling(fn, 5000));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.loading).toBe(false);
    expect(result.current.data).toEqual({ x: 1 });
    expect(result.current.error).toBeNull();
  });

  it('sets error and clears loading when the fetch rejects', async () => {
    const err = new Error('network failure');
    const fn = vi.fn().mockRejectedValue(err);
    const { result } = renderHook(() => usePolling(fn, 5000));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeNull();
    expect(result.current.error).toBe(err);
  });

  it('wraps a non-Error rejection in an Error object', async () => {
    const fn = vi.fn().mockRejectedValue('plain string error');
    const { result } = renderHook(() => usePolling(fn, 5000));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.error?.message).toBe('plain string error');
  });

  it('re-fetches after intervalMs and updates data', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce('first')
      .mockResolvedValue('second');

    const { result } = renderHook(() => usePolling(fn, 3000));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.data).toBe('first');
    expect(fn).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(result.current.data).toBe('second');
  });

  it('fires only once when intervalMs is 0 (one-shot mode)', async () => {
    const fn = vi.fn().mockResolvedValue('once');
    renderHook(() => usePolling(fn, 0));

    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stale in-flight fetch is suppressed when refresh() is called concurrently', async () => {
    // The sequence guard fires when refresh() races an in-flight initial fetch.
    let resolveSlow!: (v: string) => void;
    const slowFetch = new Promise<string>(res => { resolveSlow = res; });

    let callCount = 0;
    const fn = vi.fn().mockImplementation(() => {
      callCount++;
      return callCount === 1 ? slowFetch : Promise.resolve('fast');
    });

    // Mount: initial fetch (call #1) is in-flight, never resolved yet
    const { result } = renderHook(() => usePolling(fn, 10000));

    // Call refresh() while call #1 is still pending — call #2 resolves fast
    await act(async () => { await result.current.refresh(); });
    expect(result.current.data).toBe('fast');

    // Resolve the now-stale call #1 — must NOT overwrite 'fast'
    await act(async () => {
      resolveSlow('stale');
      await Promise.resolve();
    });

    expect(result.current.data).toBe('fast');
  });

  it('unmounting prevents stale state updates from a pending fetch', async () => {
    let resolveAfterUnmount!: (v: string) => void;
    const fn = vi.fn().mockReturnValue(new Promise<string>(res => { resolveAfterUnmount = res; }));

    const { unmount } = renderHook(() => usePolling(fn, 5000));
    unmount();

    // Resolving after unmount must not throw or cause a React warning
    await act(async () => {
      resolveAfterUnmount('late');
      await Promise.resolve();
    });
  });

  it('refresh() triggers an immediate re-fetch outside the interval schedule', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce('initial')
      .mockResolvedValue('refreshed');

    const { result } = renderHook(() => usePolling(fn, 60000));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.data).toBe('initial');
    expect(fn).toHaveBeenCalledTimes(1);

    await act(async () => { await result.current.refresh(); });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(result.current.data).toBe('refreshed');
  });
});
