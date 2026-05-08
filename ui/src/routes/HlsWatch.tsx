import { useEffect, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { api, type Channel } from '../lib/api';
import { useHls } from '../hooks/useHls';

export function HlsWatch() {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [arn, setArn] = useState('');

  const hls = useHls();

  useEffect(() => {
    let cancelled = false;
    api.listChannels().then(list => {
      if (cancelled) return;
      setChannels(list);
      const preselect = new URLSearchParams(window.location.search).get('arn');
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
    <div className="watch">
      <div className="watch-toolbar">
        <label htmlFor="hls-channel" className="muted">Channel:</label>
        <select
          id="hls-channel"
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
        <span className="badge">LL-HLS</span>
      </div>

      {loadErr && <div className="errors">failed to load channels: {loadErr}</div>}

      <div className="watch-player">
        <video ref={hls.videoRef} autoPlay playsInline controls />
        <div className={`watch-overlay ${hls.phase === 'live' ? 'ok' : hls.phase === 'failed' ? 'err' : 'info'}`}>
          {hls.phase === 'live' ? '● live (HLS)' :
           hls.phase === 'loading' ? 'buffering...' :
           hls.phase === 'failed' ? (hls.error?.slice(0, 80) || 'failed') :
           'idle'}
        </div>
      </div>

      {hls.error && <div className="errors">{hls.error}</div>}

      <div className="watch-details">
        <div className="watch-card">
          <h4>Latency</h4>
          <div className="stat"><span>Glass-to-glass</span><code>{hls.stats.latency}</code></div>
          <div className="stat"><span>Buffer</span><code>{hls.stats.buffer}</code></div>
        </div>
        <div className="watch-card">
          <h4>Stream</h4>
          <div className="stat"><span>Bandwidth</span><code>{hls.stats.bandwidth}</code></div>
          <div className="stat"><span>Quality</span><code>{hls.stats.level}</code></div>
          <div className="stat"><span>Dropped frames</span><code>{hls.stats.droppedFrames}</code></div>
        </div>
        <div className="watch-card">
          <h4>Mode</h4>
          <div className="stat"><span>Protocol</span><code>LL-HLS</code></div>
          <div className="stat"><span>Delivery</span><code>Near real-time (~2-5s)</code></div>
          <div className="stat"><span>Playlist</span><code className="watch-url">/api/channels/{arn ? encodeURIComponent(arn) : '...'}/hls/playlist.m3u8</code></div>
        </div>
      </div>
    </div>
  );
}
