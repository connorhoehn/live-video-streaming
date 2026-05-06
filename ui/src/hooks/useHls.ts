import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

export type HlsPhase = 'idle' | 'loading' | 'live' | 'failed';

export interface HlsStats {
  latency: string;
  buffer: string;
  bandwidth: string;
  level: string;
  droppedFrames: number;
}

export interface UseHlsResult {
  phase: HlsPhase;
  error: string | null;
  stats: HlsStats;
  start: (arn: string) => void;
  stop: () => void;
  videoRef: React.RefObject<HTMLVideoElement>;
}

const INITIAL_STATS: HlsStats = {
  latency: '—',
  buffer: '—',
  bandwidth: '—',
  level: '—',
  droppedFrames: 0,
};

// Backoff delays for 404/pod-restart recovery (ms). Cap at 30s.
const RECOVER_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
const MAX_RECOVER_ATTEMPTS = 5;

export function useHls(): UseHlsResult {
  const [phase, setPhase] = useState<HlsPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<HlsStats>(INITIAL_STATS);

  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const statsTimerRef = useRef<number | null>(null);
  const recoverTimerRef = useRef<number | null>(null);
  const recoverAttemptRef = useRef(0);
  const arnRef = useRef<string | null>(null);
  const stoppedRef = useRef(false);

  const clearTimers = useCallback(() => {
    if (statsTimerRef.current != null) {
      window.clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
    if (recoverTimerRef.current != null) {
      window.clearTimeout(recoverTimerRef.current);
      recoverTimerRef.current = null;
    }
  }, []);

  const stop = useCallback(() => {
    stoppedRef.current = true;
    recoverAttemptRef.current = 0;
    clearTimers();
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    setStats(INITIAL_STATS);
    setPhase('idle');
    setError(null);
  }, [clearTimers]);

  // startRef avoids stale closure in the recovery timer
  const startRef = useRef<(arn: string) => void>(() => {});

  const start = useCallback((arn: string) => {
    if (!arn) return;
    stoppedRef.current = false;
    arnRef.current = arn;
    // Reset attempt counter only on explicit user-initiated start
    if (recoverAttemptRef.current === 0) stop();

    const url = `/api/channels/${encodeURIComponent(arn)}/hls/playlist.m3u8`;
    setPhase('loading');
    setError(null);

    const video = videoRef.current;
    if (!video) {
      setError('video element not ready');
      setPhase('failed');
      return;
    }

    // Only use native HLS on Safari (Chrome returns 'maybe' for canPlayType but can't actually play HLS natively)
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
    if (isSafari && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
      video.addEventListener('loadedmetadata', () => {
        video.muted = true;
        video.play().catch(() => {});
        setPhase('live');
      }, { once: true });
      video.addEventListener('error', () => {
        setError('native HLS playback error');
        setPhase('failed');
      }, { once: true });

      statsTimerRef.current = window.setInterval(() => {
        const buffered = video.buffered;
        const bufEnd = buffered.length > 0 ? buffered.end(buffered.length - 1) : 0;
        const buf = bufEnd - video.currentTime;
        setStats({
          latency: `~${buf.toFixed(1)}s`,
          buffer: `${buf.toFixed(2)}s`,
          bandwidth: '—',
          level: 'native',
          droppedFrames: (video as HTMLVideoElement & { webkitDroppedFrameCount?: number }).webkitDroppedFrameCount ?? 0,
        });
      }, 1000);
      return;
    }

    if (!Hls.isSupported()) {
      setError('HLS not supported in this browser');
      setPhase('failed');
      return;
    }

    const hls = new Hls({
      lowLatencyMode: true,
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 5,
      enableWorker: true,
      backBufferLength: 30,
    });
    hlsRef.current = hls;

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      recoverAttemptRef.current = 0;
      video.muted = true;
      video.play().catch(() => {});
      setPhase('live');
    });

    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      // Try hls.js built-in recovery first for media errors
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
        return;
      }
      // Network errors (404, pod restart) → tear down and retry with backoff
      hls.destroy();
      hlsRef.current = null;
      if (stoppedRef.current) return;
      const attempt = recoverAttemptRef.current;
      if (attempt >= MAX_RECOVER_ATTEMPTS) {
        const msg = `HLS failed after ${MAX_RECOVER_ATTEMPTS} retries: ${data.type}/${data.details}`;
        setError(msg);
        setPhase('failed');
        return;
      }
      const delayMs = RECOVER_DELAYS_MS[Math.min(attempt, RECOVER_DELAYS_MS.length - 1)];
      recoverAttemptRef.current = attempt + 1;
      setPhase('loading');
      recoverTimerRef.current = window.setTimeout(() => {
        if (!stoppedRef.current && arnRef.current) startRef.current(arnRef.current);
      }, delayMs);
    });

    hls.loadSource(url);
    hls.attachMedia(video);

    statsTimerRef.current = window.setInterval(() => {
      if (!hlsRef.current) return;
      const h = hlsRef.current;
      const latency = h.latency != null ? `${h.latency.toFixed(1)}s` : '—';
      const buffered = video.buffered;
      const bufEnd = buffered.length > 0 ? buffered.end(buffered.length - 1) : 0;
      const buf = bufEnd - video.currentTime;
      const bw = h.bandwidthEstimate
        ? h.bandwidthEstimate >= 1e6
          ? `${(h.bandwidthEstimate / 1e6).toFixed(1)} Mbps`
          : `${(h.bandwidthEstimate / 1e3).toFixed(0)} kbps`
        : '—';
      const lvl = h.currentLevel >= 0 && h.levels[h.currentLevel]
        ? `${h.levels[h.currentLevel].height}p`
        : '—';
      const quality = video.getVideoPlaybackQuality?.();
      setStats({
        latency,
        buffer: `${buf.toFixed(2)}s`,
        bandwidth: bw,
        level: lvl,
        droppedFrames: quality?.droppedVideoFrames ?? 0,
      });
    }, 1000);
  }, [stop]);

  useEffect(() => { startRef.current = start; }, [start]);

  useEffect(() => {
    return () => {
      clearTimers();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [clearTimers]);

  return { phase, error, stats, start, stop, videoRef };
}
