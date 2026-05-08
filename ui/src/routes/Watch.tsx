// Watch — React/TypeScript port of /public/admin/watch.html. WHEP viewer with
// channel picker, status overlay, debug log, stats card and pod card.

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { api, type Channel } from '../lib/api';
import { useWhep } from '../hooks/useWhep';
import { DebugLog } from './watch/DebugLog';
import { StatsCard } from './watch/StatsCard';
import { VideoPlayer } from './watch/VideoPlayer';

const T_KEY = 'admin-theme';

export function Watch() {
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
      const preselect = new URLSearchParams(window.location.search).get('arn');
      if (preselect && list.some(c => c.arn === preselect)) {
        setArn(preselect);
        // Defer to next tick so `arn` is committed before `start` reads it.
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

      <VideoPlayer ref={whep.videoRef} phase={whep.phase} error={whep.error} />

      <StatsCard conn={whep.connState} stats={whep.stats} pod={whep.pod} />

      {debugEnabled && <DebugLog entries={whep.log} />}
    </div>
  );
}
