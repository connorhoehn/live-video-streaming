import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useStudioPublisher } from './useStudioPublisher';
import { api } from '../lib/api';
import { whipUrl } from '../lib/endpoints';
import { captureMedia } from '../lib/media';

vi.mock('../lib/api', () => ({ api: { iceServers: vi.fn() } }));
vi.mock('../lib/endpoints', () => ({ whipUrl: vi.fn() }));
vi.mock('../lib/media', () => ({
  captureMedia: vi.fn(),
  isPermissionDenied: vi.fn(() => false),
  selectedSourceKind: vi.fn((s: string) => s),
}));
vi.mock('../lib/debug', () => ({ dlog: vi.fn(), isDebug: vi.fn(() => false) }));
vi.mock('../lib/storage', () => ({
  getKey: vi.fn(() => null), getToken: vi.fn(() => 'tok'), pushRecent: vi.fn(),
}));

const mockNotify = vi.fn();
const mockShowError = vi.fn();
const mockClearError = vi.fn();
const mockConfirmAction = vi.fn(() => Promise.resolve(true));
vi.mock('../components/UIProvider', () => ({
  useUI: () => ({
    notify: mockNotify, showError: mockShowError,
    clearError: mockClearError, confirmAction: mockConfirmAction,
  }),
}));

function makePC() {
  const senders: Array<{ track: unknown; replaceTrack: ReturnType<typeof vi.fn> }> = [];
  const listeners: Record<string, Array<(e?: unknown) => void>> = {};
  return {
    connectionState: 'new' as RTCPeerConnectionState,
    iceConnectionState: 'new' as RTCIceConnectionState,
    iceGatheringState: 'complete' as RTCIceGatheringState,
    localDescription: { sdp: 'o-sdp', type: 'offer' as RTCSdpType },
    addTrack: vi.fn((t: unknown) => { const s = { track: t, replaceTrack: vi.fn().mockResolvedValue(undefined) }; senders.push(s); return s; }),
    getSenders: vi.fn(() => senders),
    createOffer: vi.fn().mockResolvedValue({ type: 'offer', sdp: 'o-sdp' }),
    setLocalDescription: vi.fn().mockResolvedValue(undefined),
    setRemoteDescription: vi.fn().mockResolvedValue(undefined),
    getStats: vi.fn().mockResolvedValue(new Map()),
    close: vi.fn(),
    addEventListener: vi.fn((ev: string, h: (e?: unknown) => void) => { (listeners[ev] ??= []).push(h); }),
    removeEventListener: vi.fn(),
    fire: (ev: string, e?: unknown) => [...(listeners[ev] ?? [])].forEach(h => h(e)),
  };
}
type MockPC = ReturnType<typeof makePC>;

function makeStream() {
  const tracks = [
    { kind: 'video', enabled: true, stop: vi.fn(), label: 'cam' },
    { kind: 'audio', enabled: true, stop: vi.fn(), label: 'mic' },
  ];
  return {
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
    _tracks: tracks,
  };
}

const ARN = 'arn:test:ch1';
const hookArgs = { selectedArn: ARN, recEnabled: false, videoRef: { current: null } as React.RefObject<HTMLVideoElement | null> };

function okFetch() {
  return vi.fn().mockResolvedValue({
    ok: true, text: vi.fn().mockResolvedValue('a-sdp'),
    headers: { get: vi.fn().mockReturnValue('/whip/r/1') },
  });
}

describe('useStudioPublisher — phase transitions', () => {
  let pcs: MockPC[];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    pcs = [];
    vi.stubGlobal('RTCPeerConnection', vi.fn(() => { const pc = makePC(); pcs.push(pc); return pc; }));
    vi.mocked(api.iceServers).mockResolvedValue({ iceServers: [] });
    vi.mocked(whipUrl).mockResolvedValue('http://sfu/whip/ch1');
    vi.mocked(captureMedia).mockResolvedValue(makeStream() as unknown as MediaStream);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('initial state: idle, not-published, no stats', () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.pubState).toBe('not-published');
    expect(result.current.state.publishing).toBe(false);
    expect(result.current.state.stats).toBeNull();
  });

  it('captureAndStart() happy path → live + published', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    expect(result.current.state.phase).toBe('live');
    expect(result.current.state.pubState).toBe('published');
    expect(result.current.state.publishing).toBe(true);
    expect(mockNotify).toHaveBeenCalledWith('Stream published', 'success');
  });

  it('captureMedia failure keeps phase idle', async () => {
    vi.mocked(captureMedia).mockRejectedValueOnce(new Error('cam denied'));
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.publishing).toBe(false);
  });

  it('WHIP POST 5xx → showError called, teardown resets to idle', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 500, text: vi.fn().mockResolvedValue('internal error'),
    }));
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    // teardown() is called after the error is set, resetting phase back to idle
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.publishing).toBe(false);
    expect(mockShowError).toHaveBeenCalledWith(
      expect.stringContaining('WHIP 500'), expect.anything(),
    );
  });

  it('stop({ silent:true }) resets to idle without confirmation', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    await act(async () => { await result.current.stop({ silent: true }); });
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.publishing).toBe(false);
    expect(mockConfirmAction).not.toHaveBeenCalled();
  });

  it('stop() with confirmation prompt calls confirmAction', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    await act(async () => { await result.current.stop(); });
    expect(mockConfirmAction).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
    expect(result.current.state.phase).toBe('idle');
  });

  it('watchdog fires after 20s when ICE is stalled → showError called', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    // ICE state remains 'new', bytes = 0 → stall condition met
    await act(async () => { await vi.advanceTimersByTimeAsync(20001); });
    expect(mockShowError).toHaveBeenCalledWith(
      expect.stringContaining('Media stalled'), expect.anything(),
    );
  });

  it('watchdog does not fire after teardown before 20s', async () => {
    vi.stubGlobal('fetch', okFetch());
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await act(async () => { await result.current.captureAndStart(); });
    await act(async () => { await result.current.stop({ silent: true }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20001); });
    expect(mockShowError).not.toHaveBeenCalledWith(
      expect.stringContaining('Media stalled'), expect.anything(),
    );
  });
});
