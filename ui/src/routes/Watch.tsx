// Watch — React/TypeScript port of /public/admin/watch.html. WHEP viewer with
// channel picker, status overlay, debug log, stats card and pod card.

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import {
  VideoPlayer,
  StatusStrip,
  StatsCard as UiStatsCard,
  NetworkQualityBadge,
  type PlayerPhase,
  type StreamMetrics,
  type NetworkQuality,
} from '@connorhoehn/ui-components/video';
import { api, type Channel } from '../lib/api';
import { useWhep } from '../hooks/useWhep';
import { DebugLog } from './watch/DebugLog';

const T_KEY = 'admin-theme';

export function Watch({ defaultArn }: { defaultArn?: string } = {}) {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [arn, setArn] = useState('');

  // Debug gating: always on for localhost; otherwise require ?debug=1.
  const debugEnabled = useMemo(() => {
    if (typeof window === 'undefined') return false;
    const isLocal = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
    if (isLocal) return true;
    return new URLSearchParams(window.location.search).get('debug') === '1';
  }, []);

  const whep = useWhep({ debug: debugEnabled });

  // Theme toggle (mirrors vanilla pages — localStorage 'admin-theme').
  // TODO: replace with shared <ThemeToggle> when components/ exists.
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window === 'undefined') return 'dark';
    const stored = window.localStorage.getItem(T_KEY);
    return stored === 'light' ? 'light' : 'dark';
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem(T_KEY, theme);
  }, [theme]);

  // Load channels — auto-start if ?arn= matches.
  useEffect(() => {
    let cancelled = false;
    api.listChannels().then(list => {
      if (cancelled) return;
      setChannels(list);
      const preselect = defaultArn || new URLSearchParams(window.location.search).get('arn');
      if (preselect && list.some(c => c.arn === preselect)) {
        setArn(preselect);
        window.setTimeout(() => { void whep.start(preselect); }, 0);
      }
    }).catch((e: Error) => {
      if (!cancelled) setLoadErr(e.message);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onChannelChange(next: string) {
    setArn(next);
    const u = new URL(window.location.href);
    if (next) u.searchParams.set('arn', next);
    else u.searchParams.delete('arn');
    window.history.replaceState(null, '', u.toString());
  }

  const isLive = whep.phase === 'live' || whep.phase === 'connecting' || whep.phase === 'reconnecting';

  // Map WHEP phase onto the ui-components PlayerPhase taxonomy. The two
  // disagree on the "live" terminology — ui-components calls it 'playing'.
  const playerPhase: PlayerPhase | 'live' | 'reconnecting' =
    whep.phase === 'live' ? 'playing' :
    whep.phase === 'failed' ? 'error' :
    whep.phase === 'reconnecting' ? 'connecting' :
    whep.phase; // 'idle' | 'connecting'

  // Track when playback first goes live so StatusStrip can show a duration
  // counter. Reset when the user stops.
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (whep.phase === 'live' && liveSince === null) setLiveSince(Date.now());
    if (whep.phase === 'idle' || whep.phase === 'failed') setLiveSince(null);
  }, [whep.phase, liveSince]);
  useEffect(() => {
    if (liveSince === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [liveSince]);
  const durationSec = liveSince ? Math.floor((now - liveSince) / 1000) : undefined;

  const metrics: StreamMetrics | null = whep.stats.bitrateBps > 0
    ? {
        bitrateBps: whep.stats.bitrateBps,
        fps: whep.stats.fps ?? 0,
        resolution: { width: whep.stats.width, height: whep.stats.height },
        packetsLost: whep.stats.packetsLost,
      }
    : null;

  // Map peer-connection + packet-loss rate onto NetworkQuality buckets.
  // Thresholds picked to be visibly responsive in dev (any sustained loss
  // ≥1 pkt/sec drops to medium) while still distinguishing healthy
  // streams. `dead` reserved for an actually-broken peer connection.
  const networkQuality: NetworkQuality | null =
    whep.phase === 'idle' ? null :
    whep.connState.conn === 'failed' || whep.connState.conn === 'disconnected' || whep.connState.conn === 'closed' ? 'dead' :
    whep.stats.packetsLostPerSec >= 10 ? 'poor' :
    whep.stats.packetsLostPerSec >= 1 ? 'medium' :
    'good';

  // Poll concurrent viewer count for the selected channel while we're
  // watching. 5s cadence matches the SFU's session-eviction window.
  const [viewerCount, setViewerCount] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!arn || !isLive) { setViewerCount(undefined); return; }
    let cancelled = false;
    const fetchOnce = () => {
      api.getChannelViewers(arn)
        .then(({ concurrent_viewers }) => { if (!cancelled) setViewerCount(concurrent_viewers); })
        .catch(() => { /* swallow — the badge just stays at last known */ });
    };
    fetchOnce();
    const id = window.setInterval(fetchOnce, 5000);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [arn, isLive]);

  return (
    <div className="flex flex-col gap-3">
      {/* TODO: replace with shared <ThemeToggle> + admin header when components/ exists. */}
      <div className="flex gap-2 items-center flex-wrap">
        <label htmlFor="watch-channel" className="text-[var(--muted)] text-xs">Channel:</label>
        <select
          id="watch-channel"
          className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2.5 py-1.5 rounded-[5px] font-[inherit] min-w-[260px] focus:outline-none focus:border-[var(--accent)]"
          value={arn}
          onChange={e => onChannelChange(e.target.value)}
          disabled={isLive}
        >
          <option value="">— select a channel —</option>
          {channels.map(c => (
            <option key={c.arn} value={c.arn}>
              {c.name || c.arn.split('/').pop()}
            </option>
          ))}
        </select>
        {isLive
          ? <Button variant="danger-solid" size="sm" onClick={() => { void whep.stop(); }}>Stop</Button>
          : <Button variant="primary" size="sm" disabled={!arn} onClick={() => { void whep.start(arn); }}>Watch</Button>}
        <span className="flex-1" />
        {whep.sfuNode && (
          <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono rounded bg-[var(--panel2)] text-[var(--muted)] border border-[var(--border)]">
            {whep.sfuNode}
          </span>
        )}
        <span className="font-mono text-xs text-[var(--muted)]">{arn}</span>
        <button
          className="bg-transparent border-none text-[var(--muted)] cursor-pointer text-base p-1 hover:text-[var(--text)]"
          title="Toggle theme"
          onClick={() => setTheme(t => (t === 'light' ? 'dark' : 'light'))}
        >
          {theme === 'light' ? '☾' : '☀'}
        </button>
      </div>

      {loadErr && (
        // TODO: replace with shared <ErrorBanner> when components/ exists.
        <div className="px-3 py-2.5 bg-[#2c1414] border border-[#5c2222] rounded-md text-[#f5b8b8] text-xs whitespace-pre-wrap break-words">failed to load channels: {loadErr}</div>
      )}

      <div className="relative">
        <VideoPlayer
          stream={whep.stream}
          phase={playerPhase as PlayerPhase}
          autoPlay
          muted={false}
          controls
          className="max-h-[75vh]"
        />
        <div className="absolute top-3 left-3 pointer-events-none">
          <StatusStrip
            phase={playerPhase}
            bitrateBps={whep.stats.bitrateBps > 0 ? whep.stats.bitrateBps : undefined}
            duration={durationSec}
            viewerCount={viewerCount}
          />
        </div>
        {networkQuality && (
          <div className="absolute top-3 right-3 pointer-events-none">
            <NetworkQualityBadge quality={networkQuality} />
          </div>
        )}
        {whep.phase === 'failed' && whep.error && (
          <div className="absolute bottom-3 left-3 right-3 bg-[rgba(115,0,0,0.85)] text-[#ffb4b4] px-3 py-2 rounded text-xs font-mono">
            {whep.error.slice(0, 200)}
          </div>
        )}
      </div>

      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
          <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Connection</h4>
          <div className="flex justify-between py-0.5 text-[13px]"><span>ICE</span><code className="text-[var(--accent)] font-mono">{whep.connState.ice}</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>DTLS</span><code className="text-[var(--accent)] font-mono">{whep.stats.dtlsState}</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Peer</span><code className="text-[var(--accent)] font-mono">{whep.connState.conn}</code></div>
        </div>
        <UiStatsCard metrics={metrics} />
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
          <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Pod</h4>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Serving</span><code className="text-[var(--accent)] font-mono">{whep.pod.nodeId ?? '—'}</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>WHEP endpoint</span><code className="text-[var(--accent)] font-mono text-[10px] break-all">{whep.pod.url ?? '—'}</code></div>
        </div>
      </div>

      {debugEnabled && <DebugLog entries={whep.log} />}
    </div>
  );
}
