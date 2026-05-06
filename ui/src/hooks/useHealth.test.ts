import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useHealth } from './useHealth';

function mockFetch(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  return vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    )
  );
}

// happy-dom's localStorage is a broken stub in this env — provide a real one.
let lsStore: Record<string, string> = {};
const localStorageMock = {
  getItem: (key: string) => lsStore[key] ?? null,
  setItem: (key: string, val: string) => { lsStore[key] = val; },
  removeItem: (key: string) => { delete lsStore[key]; },
};

describe('useHealth', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    lsStore = {};
    vi.stubGlobal('localStorage', localStorageMock);
    vi.stubGlobal('fetch', mockFetch({ nodeId: 'n1', uptime: 42 }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts in loading state with zero/false defaults', async () => {
    const { result } = renderHook(() => useHealth());
    expect(result.current.loading).toBe(true);
    expect(result.current.healthy).toBe(false);
    expect(result.current.nodeId).toBe('');
    expect(result.current.uptime).toBe(0);
    expect(result.current.latencyMs).toBe(0);
    expect(result.current.error).toBeNull();
    // drain the initial fetch so cleanup doesn't produce an act() warning
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  });

  it('populates health snapshot after a successful fetch', async () => {
    vi.stubGlobal('fetch', mockFetch({ nodeId: 'node-x', uptime: 120 }));
    const { result } = renderHook(() => useHealth());

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.loading).toBe(false);
    expect(result.current.healthy).toBe(true);
    expect(result.current.nodeId).toBe('node-x');
    expect(result.current.uptime).toBe(120);
    expect(result.current.error).toBeNull();
  });

  it('latencyMs is non-negative after a fetch', async () => {
    const { result } = renderHook(() => useHealth());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('healthy=false when the response status is non-ok', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(new Response('Service Unavailable', { status: 503 }))
    ));
    const { result } = renderHook(() => useHealth());

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.healthy).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('healthy=false when fetch throws (network error)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('network down'))));
    const { result } = renderHook(() => useHealth());

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.healthy).toBe(false);
    expect(result.current.loading).toBe(false);
    // fetchHealth swallows the network error and returns a resolved value,
    // so usePolling never sees a rejection — error stays null
    expect(result.current.error).toBeNull();
  });

  it('uses uptimeSec when uptime field is absent', async () => {
    vi.stubGlobal('fetch', mockFetch({ nodeId: 'n', uptimeSec: 99 }));
    const { result } = renderHook(() => useHealth());

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.uptime).toBe(99);
  });

  it('uses admin-bearer token from localStorage', async () => {
    localStorage.setItem('admin-bearer', 'secret-tok');
    const fetchMock = mockFetch({ nodeId: 'n', uptime: 0 });
    vi.stubGlobal('fetch', fetchMock);
    renderHook(() => useHealth());

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/health',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer secret-tok' }),
      })
    );
  });

  it('falls back to "admin" token when admin-bearer is absent from localStorage', async () => {
    const fetchMock = mockFetch({ nodeId: 'n', uptime: 0 });
    vi.stubGlobal('fetch', fetchMock);
    renderHook(() => useHealth());

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/health',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer admin' }),
      })
    );
  });

  it('re-polls after the interval elapses', async () => {
    const fetchMock = mockFetch({ nodeId: 'n', uptime: 0 });
    vi.stubGlobal('fetch', fetchMock);
    renderHook(() => useHealth(3000));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
