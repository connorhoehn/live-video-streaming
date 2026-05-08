// Dedicated test-client page. The whole point of Phase 8: stop patching
// Studio HTML to iterate — this page lets you point a WHIP publisher at any
// channel with a configurable source (camera / screen / test canvas / loop
// file) so you can stress the SFU without touching the real Studio UI.

import { useEffect, useState } from 'react';
import { api, type Channel, type Endpoint } from '../lib/api';
import { publishWhip, type Publisher } from '../lib/publisher';
import { buildTestCanvas, buildLoopFile } from '../lib/sources';

type Source = 'camera' | 'screen' | 'canvas' | 'file';

export function TestClient() {
  const [channels, setChannels]   = useState<Channel[]>([]);
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [arn, setArn]             = useState('');
  const [source, setSource]       = useState<Source>('canvas');
  const [running, setRunning]     = useState(false);
  const [status, setStatus]       = useState<{ ice: string; conn: string }>({ ice: 'new', conn: 'new' });
  const [bytes, setBytes]         = useState(0);
  const [err, setErr]             = useState<string | null>(null);
  const [pub, setPub]             = useState<Publisher | null>(null);

  useEffect(() => {
    api.listChannels().then(setChannels).catch(e => setErr(e.message));
    api.listEndpoints().then(setEndpoints).catch(() => {});
  }, []);

  useEffect(() => {
    if (!pub) return;
    const t = setInterval(async () => {
      const stats = await pub.pc.getStats();
      let total = 0;
      stats.forEach(r => { if (r.type === 'outbound-rtp' && !r.isRemote) total += (r as RTCOutboundRtpStreamStats).bytesSent ?? 0; });
      setBytes(total);
    }, 1000);
    return () => clearInterval(t);
  }, [pub]);

  async function start() {
    setErr(null);
    setStatus({ ice: 'new', conn: 'new' });
    try {
      const stream = await grab(source);
      const p = await publishWhip({
        arn,
        stream,
        onState: setStatus,
      });
      setPub(p);
      setRunning(true);
    } catch (e) { setErr((e as Error).message); }
  }

  async function stop() {
    if (pub) await pub.stop();
    setPub(null);
    setRunning(false);
    setBytes(0);
  }

  return (
    <div>
      <h1>Test client</h1>
      <p className="text-[var(--muted)] text-xs">Minimal WHIP publisher for stress-testing the SFU. No preview chrome, no pause button, no recording badge — this is a test rig.</p>

      <div className="flex gap-4 items-end mb-4 flex-wrap">
        <label>Channel
          <select value={arn} onChange={e => setArn(e.target.value)} disabled={running}>
            <option value="">— pick a channel —</option>
            {channels.map(c => <option key={c.arn} value={c.arn}>{c.name || c.arn.split('/').pop()}</option>)}
          </select>
        </label>
        <label>Source
          <select value={source} onChange={e => setSource(e.target.value as Source)} disabled={running}>
            <option value="canvas">Test canvas (1kbps colour bars)</option>
            <option value="camera">Camera + mic</option>
            <option value="screen">Screen + mic</option>
            <option value="file">Loop file (video/test.mp4)</option>
          </select>
        </label>
        {running
          ? <button onClick={stop} className="bg-[var(--red)] border border-[var(--red)] text-white px-3 py-1.5 rounded-md text-[13px] cursor-pointer">Stop</button>
          : <button onClick={start} disabled={!arn} className="bg-[var(--accent2)] border border-[var(--accent2)] text-white px-3 py-1.5 rounded-md text-[13px] cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed">Start publishing</button>}
      </div>

      <div className="flex gap-4 items-center flex-wrap my-3">
        <div><span className="text-[var(--muted)] text-xs mr-1">ICE</span>  <code>{status.ice}</code></div>
        <div><span className="text-[var(--muted)] text-xs mr-1">Conn</span> <code>{status.conn}</code></div>
        <div><span className="text-[var(--muted)] text-xs mr-1">Bytes</span><code>{bytes.toLocaleString()}</code></div>
      </div>

      {endpoints.length > 0 && (
        <details className="my-3">
          <summary>Cluster endpoints ({endpoints.length})</summary>
          <table>
            <thead><tr><th>nodeId</th><th>url</th><th>healthy</th><th>cpu</th><th>conn</th></tr></thead>
            <tbody>{endpoints.map(e => (
              <tr key={e.nodeId} className={e.self ? 'bg-[rgba(155,255,187,0.06)]' : ''}>
                <td>{e.nodeId}{e.self && ' (this pod)'}</td>
                <td><code>{e.url}</code></td>
                <td>{e.healthy ? '✓' : '✗'}</td>
                <td>{e.cpu?.toFixed(1) ?? '—'}</td>
                <td>{e.connections ?? '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </details>
      )}

      {err && <div className="text-[var(--red)] text-xs">{err}</div>}
    </div>
  );
}

async function grab(source: Source): Promise<MediaStream> {
  if (source === 'camera')
    return navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
  if (source === 'screen')
    return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  if (source === 'canvas')
    return buildTestCanvas({ fps: 30, width: 640, height: 360 });
  if (source === 'file')
    return buildLoopFile('/ui/video/test.mp4');
  throw new Error('unknown source: ' + source);
}
