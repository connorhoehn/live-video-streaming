import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useHls } from './useHls';
import Hls from 'hls.js';

describe('useHls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts in idle phase', () => {
    const { result } = renderHook(() => useHls());
    expect(result.current.phase).toBe('idle');
    expect(result.current.error).toBeNull();
    expect(result.current.stats.latency).toBe('—');
  });

  it('transitions to loading when start() is called with valid ARN and video ready', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult;
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    act(() => {
      result.current.start('channel/test-arn');
    });

    expect(result.current.phase).toBe('loading');
  });

  it('fails when start() called before videoRef is mounted', () => {
    const { result } = renderHook(() => useHls());

    // videoRef.current is null initially
    act(() => {
      result.current.start('channel/test-arn');
    });

    expect(result.current.phase).toBe('failed');
    expect(result.current.error).toBe('video element not ready');
  });

  it('uses Safari native HLS when canPlayType returns truthy', async () => {
    const { result } = renderHook(() => useHls());

    // Mock a video element that supports native HLS
    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn((type: string) =>
      type === 'application/vnd.apple.mpegurl' ? 'maybe' : ''
    );
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    act(() => {
      result.current.start('channel/safari-test');
    });

    expect(result.current.phase).toBe('loading');
    expect(mockVideo.src).toContain('safari-test');
    expect(mockVideo.src).toContain('playlist.m3u8');

    // Hls.js should NOT be instantiated for Safari native
    expect(Hls).not.toHaveBeenCalled();
  });

  it('fires loadedmetadata event on Safari path and transitions to live', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn((type: string) =>
      type === 'application/vnd.apple.mpegurl' ? 'maybe' : ''
    );
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    act(() => {
      result.current.start('channel/safari-live');
    });

    expect(result.current.phase).toBe('loading');

    // Simulate loadedmetadata event
    act(() => {
      mockVideo.dispatchEvent(new Event('loadedmetadata'));
    });

    expect(result.current.phase).toBe('live');
  });

  it('uses hls.js when native HLS not supported', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult; // no native HLS
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    act(() => {
      result.current.start('channel/hlsjs-test');
    });

    expect(Hls).toHaveBeenCalledWith(expect.objectContaining({
      lowLatencyMode: true,
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 5,
      enableWorker: true,
      backBufferLength: 30,
    }));

    const hlsInstance = (Hls as any).mock.results[0].value;
    expect(hlsInstance.loadSource).toHaveBeenCalledWith(
      expect.stringContaining('hlsjs-test')
    );
    expect(hlsInstance.attachMedia).toHaveBeenCalledWith(mockVideo);
  });

  it('transitions to live on MANIFEST_PARSED event', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult;
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    let manifestCallback: (() => void) | null = null;
    const mockOn = vi.fn((event: string, cb: () => void) => {
      if (event === Hls.Events.MANIFEST_PARSED) {
        manifestCallback = cb;
      }
    });
    (Hls as any).mockImplementation(() => ({
      loadSource: vi.fn(),
      attachMedia: vi.fn(),
      destroy: vi.fn(),
      on: mockOn,
      latency: null,
      bandwidthEstimate: 0,
      currentLevel: -1,
      levels: [],
    }));

    act(() => {
      result.current.start('channel/manifest-test');
    });

    expect(result.current.phase).toBe('loading');

    // Fire MANIFEST_PARSED
    act(() => {
      manifestCallback?.();
    });

    expect(result.current.phase).toBe('live');
  });

  it('transitions to failed on fatal ERROR event', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult;
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    let errorCallback: ((event: any, data: any) => void) | null = null;
    const mockDestroy = vi.fn();
    const mockOn = vi.fn((event: string, cb: (e: any, d: any) => void) => {
      if (event === Hls.Events.ERROR) {
        errorCallback = cb;
      }
    });
    (Hls as any).mockImplementation(() => ({
      loadSource: vi.fn(),
      attachMedia: vi.fn(),
      destroy: mockDestroy,
      on: mockOn,
      latency: null,
      bandwidthEstimate: 0,
      currentLevel: -1,
      levels: [],
    }));

    act(() => {
      result.current.start('channel/error-test');
    });

    // Fire fatal error
    act(() => {
      errorCallback?.('error', { fatal: true, type: 'networkError', details: 'manifestLoadError' });
    });

    expect(result.current.phase).toBe('failed');
    expect(result.current.error).toContain('networkError');
    expect(mockDestroy).toHaveBeenCalled();
  });

  it('clears timers and destroys hls.js instance on stop()', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult;
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    const mockDestroy = vi.fn();
    (Hls as any).mockImplementation(() => ({
      loadSource: vi.fn(),
      attachMedia: vi.fn(),
      destroy: mockDestroy,
      on: vi.fn(),
      latency: null,
      bandwidthEstimate: 0,
      currentLevel: -1,
      levels: [],
    }));

    act(() => {
      result.current.start('channel/stop-test');
    });

    act(() => {
      result.current.stop();
    });

    expect(mockDestroy).toHaveBeenCalled();
    expect(result.current.phase).toBe('idle');
    expect(result.current.stats.latency).toBe('—');
  });

  it('updates stats on interval when live (hls.js path)', () => {
    const { result } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult;
    mockVideo.currentTime = 10;
    Object.defineProperty(mockVideo, 'buffered', {
      value: {
        length: 1,
        end: () => 12,
      },
    });
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    let manifestCallback: (() => void) | null = null;
    const mockOn = vi.fn((event: string, cb: () => void) => {
      if (event === Hls.Events.MANIFEST_PARSED) {
        manifestCallback = cb;
      }
    });
    (Hls as any).mockImplementation(() => ({
      loadSource: vi.fn(),
      attachMedia: vi.fn(),
      destroy: vi.fn(),
      on: mockOn,
      latency: 2.5,
      bandwidthEstimate: 2500000,
      currentLevel: 0,
      levels: [{ height: 720 }],
    }));

    act(() => {
      result.current.start('channel/stats-test');
      manifestCallback?.();
    });

    // Fast-forward 1 second to trigger stats update
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(result.current.stats.latency).toBe('2.5s');
    expect(result.current.stats.bandwidth).toBe('2.5 Mbps');
    expect(result.current.stats.level).toBe('720p');
    expect(result.current.stats.buffer).toContain('2.00s');
  });

  it('cleans up on unmount', () => {
    const { result, unmount } = renderHook(() => useHls());

    const mockVideo = document.createElement('video');
    mockVideo.canPlayType = vi.fn(() => '') as unknown as (type: string) => CanPlayTypeResult;
    Object.defineProperty(result.current.videoRef, 'current', {
      value: mockVideo,
      writable: true,
    });

    const mockDestroy = vi.fn();
    (Hls as any).mockImplementation(() => ({
      loadSource: vi.fn(),
      attachMedia: vi.fn(),
      destroy: mockDestroy,
      on: vi.fn(),
      latency: null,
      bandwidthEstimate: 0,
      currentLevel: -1,
      levels: [],
    }));

    act(() => {
      result.current.start('channel/unmount-test');
    });

    unmount();

    expect(mockDestroy).toHaveBeenCalled();
  });
});
