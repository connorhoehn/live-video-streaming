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
  sfuNode: string | null;
  start: (arn: string) => void;
  stop: () => void;
  videoRef: React.RefObject<HTMLVideoElement | null>;
}

const INITIAL_STATS: HlsStats = {
  latency: '—',
  buffer: '—',
  bandwidth: '—',
  level: '—',
  droppedFrames: 0,
};

export function useHls(): UseHlsResult {
  const [phase, setPhase] = useState<HlsPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<HlsStats>(INITIAL_STATS);
  const [sfuNode, setSfuNode] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const statsTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (statsTimerRef.current != null) {
      window.clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
  }, []);

  const stop = useCallback(() => {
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
    setSfuNode(null);
    setPhase('idle');
    setError(null);
  }, [clearTimers]);

  const start = useCallback((arn: string) => {
    if (!arn) return;
    stop();

    const url = `/api/channels/${encodeURIComponent(arn)}/hls/playlist.m3u8`;
    setPhase('loading');
    setError(null);

    const video = videoRef.current;
    if (!video) {
      setError('video element not ready');
      setPhase('failed');
      return;
    }

    // Prefer hls.js over native — it retries on 503 during cold start.
    // Fall back to native only when MSE is unavailable (old iOS).
    if (!Hls.isSupported()) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url;
        video.addEventListener('loadedmetadata', () => {
          video.play();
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
      manifestLoadingMaxRetry: 10,
      manifestLoadingRetryDelay: 1000,
      levelLoadingMaxRetry: 10,
      levelLoadingRetryDelay: 1000,
    });
    hlsRef.current = hls;

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      video.play();
      setPhase('live');
    });

    // Capture X-SFU-Node from a HEAD request to the playlist URL.
    void fetch(url, { method: 'HEAD' }).then(r => {
      const node = r.headers.get('X-SFU-Node');
      if (node) setSfuNode(node);
    }).catch(() => { /* best-effort */ });

    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) {
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          hls.startLoad();
          return;
        }
        setError(`HLS error: ${data.type} / ${data.details}`);
        setPhase('failed');
        hls.destroy();
        hlsRef.current = null;
      }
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

  useEffect(() => {
    return () => {
      clearTimers();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [clearTimers]);

  return { phase, error, stats, sfuNode, start, stop, videoRef };
}
