import { useEffect, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { cn } from '../lib/cn';
import { api, type Channel } from '../lib/api';
import { useHls } from '../hooks/useHls';

export function HlsWatch({ defaultArn }: { defaultArn?: string } = {}) {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [arn, setArn] = useState('');

  const hls = useHls();

  useEffect(() => {
    let cancelled = false;
    api.listChannels().then(list => {
      if (cancelled) return;
      setChannels(list);
      const preselect = defaultArn || new URLSearchParams(window.location.search).get('arn');
      if (preselect && list.some(c => c.arn === preselect)) {
        setArn(preselect);
        window.setTimeout(() => hls.start(preselect), 0);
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

  const isLive = hls.phase === 'live' || hls.phase === 'loading';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2 items-center flex-wrap">
        <label htmlFor="hls-channel" className="text-[var(--muted)] text-xs">Channel:</label>
        <select
          id="hls-channel"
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
          ? <Button variant="danger-solid" size="sm" onClick={hls.stop}>Stop</Button>
          : <Button variant="primary" size="sm" disabled={!arn} onClick={() => hls.start(arn)}>Watch (HLS)</Button>}
        <span className="text-[var(--muted)] text-xs font-medium">LL-HLS</span>
        {hls.sfuNode && (
          <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono rounded bg-[var(--panel2)] text-[var(--muted)] border border-[var(--border)]">
            {hls.sfuNode}
          </span>
        )}
      </div>

      {loadErr && <div className="px-3 py-2.5 bg-[#2c1414] border border-[#5c2222] rounded-md text-[#f5b8b8] text-xs whitespace-pre-wrap break-words">failed to load channels: {loadErr}</div>}

      <div className="relative bg-black border border-[var(--border)] rounded-md overflow-hidden flex items-center justify-center aspect-video max-h-[75vh]">
        <video ref={hls.videoRef} autoPlay playsInline controls className="w-full h-full" />
        <div className={cn(
          'absolute top-3 left-3 bg-black/70 px-2.5 py-1.5 rounded font-mono text-xs leading-tight text-white',
          hls.phase === 'live' && 'bg-[rgba(0,80,0,0.7)] text-[#b9f5c2]',
          hls.phase === 'failed' && 'bg-[rgba(115,0,0,0.85)] text-[#ffb4b4]',
        )}>
          {hls.phase === 'live' ? '● live (HLS)' :
           hls.phase === 'loading' ? 'buffering...' :
           hls.phase === 'failed' ? (hls.error?.slice(0, 80) || 'failed') :
           'idle'}
        </div>
      </div>

      {hls.error && <div className="px-3 py-2.5 bg-[#2c1414] border border-[#5c2222] rounded-md text-[#f5b8b8] text-xs whitespace-pre-wrap break-words">{hls.error}</div>}

      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
          <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Latency</h4>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Glass-to-glass</span><code className="text-[var(--accent)] font-mono">{hls.stats.latency}</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Buffer</span><code className="text-[var(--accent)] font-mono">{hls.stats.buffer}</code></div>
        </div>
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
          <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Stream</h4>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Bandwidth</span><code className="text-[var(--accent)] font-mono">{hls.stats.bandwidth}</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Quality</span><code className="text-[var(--accent)] font-mono">{hls.stats.level}</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Dropped frames</span><code className="text-[var(--accent)] font-mono">{hls.stats.droppedFrames}</code></div>
        </div>
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
          <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Mode</h4>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Protocol</span><code className="text-[var(--accent)] font-mono">LL-HLS</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Delivery</span><code className="text-[var(--accent)] font-mono">Near real-time (~2-5s)</code></div>
          <div className="flex justify-between py-0.5 text-[13px]"><span>Playlist</span><code className="text-[var(--accent)] font-mono text-[10px] break-all">/api/channels/{arn ? encodeURIComponent(arn) : '...'}/hls/playlist.m3u8</code></div>
        </div>
      </div>
    </div>
  );
}
