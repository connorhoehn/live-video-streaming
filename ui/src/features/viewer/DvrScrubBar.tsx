import { useCallback, useEffect, useRef, useState } from 'react';

interface DvrScrubBarProps {
  channelArn: string;
  windowHours?: number; // default 1
  onPlaylistChange: (url: string | null) => void; // null = back to live
}

function toIso(ms: number) {
  return new Date(ms).toISOString();
}

export function DvrScrubBar({ channelArn, windowHours = 1, onPlaylistChange }: DvrScrubBarProps) {
  const windowMs = windowHours * 3600 * 1000;
  const [scrubPct, setScrubPct] = useState<number | null>(null); // null = live
  const [isLive, setIsLive] = useState(true);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [nowMs, setNowMs] = useState(Date.now);

  // Keep nowMs in sync so slider label stays accurate
  useEffect(() => {
    tickRef.current = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => { if (tickRef.current) clearInterval(tickRef.current); };
  }, []);

  const buildDvrUrl = useCallback((pct: number) => {
    const toMs = nowMs - (1 - pct) * windowMs;
    const fromMs = toMs - windowMs;
    const base = `/api/channels/${encodeURIComponent(channelArn)}/dvr/playlist.m3u8`;
    return `${base}?from=${toIso(fromMs)}&to=${toIso(toMs)}`;
  }, [channelArn, nowMs, windowMs]);

  function handleScrub(e: React.ChangeEvent<HTMLInputElement>) {
    const pct = parseFloat(e.target.value) / 100;
    setScrubPct(pct);
    if (pct >= 0.99) {
      goLive();
    } else {
      setIsLive(false);
      onPlaylistChange(buildDvrUrl(pct));
    }
  }

  function goLive() {
    setScrubPct(null);
    setIsLive(true);
    onPlaylistChange(null);
  }

  function formatOffset(pct: number): string {
    const offsetMs = (1 - pct) * windowMs;
    if (offsetMs < 60_000) return 'live';
    const m = Math.floor(offsetMs / 60_000);
    const h = Math.floor(m / 60);
    if (h > 0) return `-${h}h ${m % 60}m`;
    return `-${m}m`;
  }

  const sliderValue = scrubPct !== null ? Math.round(scrubPct * 100) : 100;

  return (
    <div className="dvr-scrub-bar" role="group" aria-label="DVR timeline">
      <input
        type="range"
        className="dvr-slider"
        min={0}
        max={100}
        value={sliderValue}
        onChange={handleScrub}
        aria-label="Seek in DVR window"
        aria-valuetext={scrubPct !== null ? formatOffset(scrubPct) : 'live'}
      />

      <div className="dvr-labels">
        <span className="dvr-label-left muted">-{windowHours}h</span>
        {!isLive && scrubPct !== null && (
          <span className="dvr-offset">{formatOffset(scrubPct)}</span>
        )}
        <span className={`dvr-label-right${isLive ? ' live' : ' muted'}`}>
          {isLive ? '🔴 LIVE' : 'LIVE'}
        </span>
      </div>

      {!isLive && (
        <button className="btn small dvr-live-btn" onClick={goLive}>
          Back to live
        </button>
      )}
    </div>
  );
}
