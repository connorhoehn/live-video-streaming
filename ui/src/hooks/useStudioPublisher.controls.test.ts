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
vi.mock('../components/UIProvider', () => ({
  useUI: () => ({
    notify: mockNotify, showError: mockShowError,
    clearError: mockClearError, confirmAction: vi.fn(() => Promise.resolve(true)),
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

describe('useStudioPublisher — controls', () => {
  let pcs: MockPC[];
  let stream1: ReturnType<typeof makeStream>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    pcs = [];
    stream1 = makeStream();
    vi.stubGlobal('RTCPeerConnection', vi.fn(() => { const pc = makePC(); pcs.push(pc); return pc; }));
    vi.stubGlobal('fetch', okFetch());
    vi.mocked(api.iceServers).mockResolvedValue({ iceServers: [] });
    vi.mocked(whipUrl).mockResolvedValue('http://sfu/whip/ch1');
    vi.mocked(captureMedia).mockResolvedValue(stream1 as unknown as MediaStream);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function startPublish(result: ReturnType<typeof renderHook<ReturnType<typeof useStudioPublisher>, typeof hookArgs>>['result']) {
    await act(async () => { await result.current.captureAndStart(); });
    expect(result.current.state.phase).toBe('live');
  }

  it('togglePause disables all tracks and sets paused=true', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    act(() => { result.current.togglePause(); });
    expect(result.current.state.paused).toBe(true);
    expect(stream1._tracks[0].enabled).toBe(false); // video disabled
    expect(stream1._tracks[1].enabled).toBe(false); // audio disabled
    expect(mockNotify).toHaveBeenCalledWith('Stream paused', 'info');
  });

  it('togglePause second call re-enables tracks and sets paused=false', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    act(() => { result.current.togglePause(); });
    act(() => { result.current.togglePause(); });
    expect(result.current.state.paused).toBe(false);
    expect(stream1._tracks[0].enabled).toBe(true);
    expect(stream1._tracks[1].enabled).toBe(true);
    expect(mockNotify).toHaveBeenCalledWith('Stream resumed', 'info');
  });

  it('setSource when NOT live flips source state only (no replaceTrack)', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    // connectionState is 'new' (not 'connected') so swapSource is skipped
    await act(async () => { await result.current.setSource('screen'); });
    expect(result.current.state.source).toBe('screen');
    // captureMedia called only once (initial capture) — no second call for swap
    expect(vi.mocked(captureMedia)).toHaveBeenCalledTimes(1);
  });

  it('setSource when LIVE (connectionState=connected) calls replaceTrack', async () => {
    const stream2 = makeStream();
    vi.mocked(captureMedia)
      .mockResolvedValueOnce(stream1 as unknown as MediaStream)
      .mockResolvedValueOnce(stream2 as unknown as MediaStream);
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    // Simulate connected PC so swapSource path is taken
    pcs[0].connectionState = 'connected';
    await act(async () => { await result.current.setSource('screen'); });
    expect(vi.mocked(captureMedia)).toHaveBeenCalledTimes(2);
    const senders = pcs[0].getSenders();
    const calledReplaceTrack = senders.some(s => (s.replaceTrack as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect(calledReplaceTrack).toBe(true);
  });

  it('setAudio(false) disables audio tracks', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    act(() => { result.current.setAudio(false); });
    expect(result.current.state.audio).toBe(false);
    expect(stream1._tracks[1].enabled).toBe(false); // audio track disabled
    expect(stream1._tracks[0].enabled).toBe(true);  // video unaffected
  });

  it('setAudio(true) re-enables audio tracks', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    act(() => { result.current.setAudio(false); });
    act(() => { result.current.setAudio(true); });
    expect(result.current.state.audio).toBe(true);
    expect(stream1._tracks[1].enabled).toBe(true);
  });

  it('keyboard P triggers togglePause when publishing', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    expect(result.current.state.paused).toBe(false);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true })); });
    expect(result.current.state.paused).toBe(true);
  });

  it('keyboard P is ignored when focus is inside an input', async () => {
    const { result } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    const input = document.createElement('input');
    document.body.appendChild(input);
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true })); });
    expect(result.current.state.paused).toBe(false);
    document.body.removeChild(input);
  });

  it('unmount closes the RTCPeerConnection and stops all tracks', async () => {
    const { result, unmount } = renderHook(() => useStudioPublisher(hookArgs));
    await startPublish(result);
    act(() => { unmount(); });
    expect(pcs[0].close).toHaveBeenCalled();
    expect(stream1._tracks[0].stop).toHaveBeenCalled();
    expect(stream1._tracks[1].stop).toHaveBeenCalled();
  });
});
