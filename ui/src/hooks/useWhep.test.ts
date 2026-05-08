import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWhep } from './useWhep';
import { api, whepPublish, whepTeardown } from '../lib/api';
import { pickEndpoint } from '../lib/endpoints';

vi.mock('../lib/api', () => ({
  api: { iceServers: vi.fn() },
  whepPublish: vi.fn(),
  whepTeardown: vi.fn(),
}));

vi.mock('../lib/endpoints', () => ({
  pickEndpoint: vi.fn(),
}));

function makeMockPC() {
  const listeners: Record<string, Array<() => void>> = {};
  const mock = {
    connectionState: 'new' as RTCPeerConnectionState,
    iceConnectionState: 'new' as RTCIceConnectionState,
    iceGatheringState: 'complete' as RTCIceGatheringState,
    localDescription: { sdp: 'offer-sdp', type: 'offer' as RTCSdpType },
    addTransceiver: vi.fn(),
    createOffer: vi.fn().mockResolvedValue({ type: 'offer', sdp: 'offer-sdp' }),
    setLocalDescription: vi.fn().mockResolvedValue(undefined),
    setRemoteDescription: vi.fn().mockResolvedValue(undefined),
    getStats: vi.fn().mockResolvedValue(new Map()),
    close: vi.fn(() => { mock.connectionState = 'closed'; }),
    addEventListener: vi.fn((event: string, handler: () => void) => {
      (listeners[event] ??= []).push(handler);
    }),
    removeEventListener: vi.fn((event: string, handler: () => void) => {
      if (listeners[event]) listeners[event] = listeners[event].filter(h => h !== handler);
    }),
    fireEvent(event: string) { [...(listeners[event] ?? [])].forEach(h => h()); },
  };
  return mock;
}

type MockPC = ReturnType<typeof makeMockPC>;

describe('useWhep', () => {
  let pcs: MockPC[];
  const latestPC = () => pcs[pcs.length - 1];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    pcs = [];
    vi.stubGlobal('RTCPeerConnection', vi.fn(() => {
      const pc = makeMockPC();
      pcs.push(pc);
      return pc;
    }));
    vi.mocked(api.iceServers).mockResolvedValue({ iceServers: [] });
    vi.mocked(whepPublish).mockResolvedValue({ answerSdp: 'answer-sdp', location: '/whep/r/1', sfuNode: 'node-1' });
    vi.mocked(whepTeardown).mockResolvedValue(undefined);
    vi.mocked(pickEndpoint).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts in idle phase with no error', () => {
    const { result } = renderHook(() => useWhep());
    expect(result.current.phase).toBe('idle');
    expect(result.current.error).toBeNull();
  });

  it('transitions to connecting when start() is called', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });
    expect(result.current.phase).toBe('connecting');
  });

  it('transitions to live when connectionState becomes connected', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });
    act(() => {
      latestPC().connectionState = 'connected';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('live');
  });

  it('connectionState "disconnected" → phase "reconnecting"', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });
    act(() => {
      latestPC().connectionState = 'disconnected';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('reconnecting');
  });

  it('connectionState "failed" → phase "reconnecting"', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });
    act(() => {
      latestPC().connectionState = 'failed';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('reconnecting');
  });

  it('first reconnect fires after 1 s and creates a new RTCPeerConnection', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });
    expect(pcs).toHaveLength(1);

    act(() => {
      latestPC().connectionState = 'disconnected';
      latestPC().fireEvent('connectionstatechange');
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(pcs).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(pcs).toHaveLength(2);
  });

  it('stop() cancels a pending reconnect and returns to idle', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });

    act(() => {
      latestPC().connectionState = 'disconnected';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('reconnecting');

    await act(async () => { await result.current.stop(); });
    expect(result.current.phase).toBe('idle');

    // Timer advance must not trigger a new PC
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(pcs).toHaveLength(1);
  });

  it('gives up after MAX_RECONNECT_ATTEMPTS (5) and transitions to failed', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });

    // Exhaust 5 reconnect slots: delays 1s, 2s, 4s, 8s, 16s
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      const pc = latestPC();
      act(() => {
        pc.connectionState = 'failed';
        pc.fireEvent('connectionstatechange');
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    }

    // 6th failure: attempt=5 >= MAX_RECONNECT_ATTEMPTS → give up
    act(() => {
      latestPC().connectionState = 'failed';
      latestPC().fireEvent('connectionstatechange');
    });

    expect(result.current.phase).toBe('failed');
    expect(result.current.error).toContain('gave up');
  });

  it('successful reconnect resets the attempt counter', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });

    act(() => {
      latestPC().connectionState = 'disconnected';
      latestPC().fireEvent('connectionstatechange');
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(pcs).toHaveLength(2);

    // Reconnect succeeds — counter resets to 0
    act(() => {
      latestPC().connectionState = 'connected';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('live');

    // Another disconnect must trigger reconnect (not give up immediately)
    act(() => {
      latestPC().connectionState = 'disconnected';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('reconnecting');
  });

  it('stop() from live phase returns to idle', async () => {
    const { result } = renderHook(() => useWhep());
    await act(async () => { await result.current.start('test-arn'); });
    act(() => {
      latestPC().connectionState = 'connected';
      latestPC().fireEvent('connectionstatechange');
    });
    expect(result.current.phase).toBe('live');

    await act(async () => { await result.current.stop(); });
    expect(result.current.phase).toBe('idle');
    expect(result.current.error).toBeNull();
  });
});
