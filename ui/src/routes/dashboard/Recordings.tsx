// Recordings tab — channel dropdown + table of recordings (id, started,
// duration, size, destination, segments). Refreshes on tab focus and via
// the explicit Refresh button.

import { useEffect, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { api, type Recording } from '../../lib/api';
import type { UseChannelsResult } from '../../hooks/useChannels';

const shortArn = (a: string) => a.split('/').slice(-2).join('/');

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

interface Props {
  channels: UseChannelsResult;
}

export function Recordings({ channels }: Props) {
  const [arn, setArn] = useState('');
  const [recs, setRecs] = useState<Recording[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [status, setStatus] = useState('');

  async function load() {
    if (!arn) {
      setRecs(null); setStatus(''); return;
    }
    setStatus('loading…');
    try {
      const r = await api.listRecordings(arn);
      setRecs(r || []);
      setStatus(`${(r || []).length} recording(s)`);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
      setStatus('error');
    }
  }

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [arn]);

  // Refresh on tab focus.
  useEffect(() => {
    const onFocus = () => { if (arn) void load(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arn]);

  return (
    <>
      <div className="dash-toolbar">
        <select style={{ minWidth: 280 }} value={arn} onChange={e => setArn(e.target.value)}>
          <option value="">— select a channel —</option>
          {channels.channels.map(ch => (
            <option key={ch.arn} value={ch.arn}>{ch.name || shortArn(ch.arn)}</option>
          ))}
        </select>
        <Button variant="ghost" size="sm" onClick={() => void load()}>Refresh</Button>
        <span className="muted">{status}</span>
        <span className="grow" />
      </div>

      {!arn ? (
        <div className="empty-state">
          <h3>Select a channel</h3>
          <p>Choose a channel above to view its recordings.</p>
        </div>
      ) : err ? (
        <div className="empty-state"><h3>Error</h3><p>{err}</p></div>
      ) : !recs ? (
        <div className="empty-state"><p>Loading…</p></div>
      ) : recs.length === 0 ? (
        <div className="empty-state">
          <h3>No recordings</h3>
          <p>Enable recording in the channel's configuration and start publishing to create recordings.</p>
        </div>
      ) : (
        <div className="dash">
          <table className="channels-table">
            <thead><tr>
              <th>Recording ID</th><th>Started</th><th>Duration</th><th>Size</th><th>Destination</th><th>Segments</th>
            </tr></thead>
            <tbody>
              {recs.slice().reverse().map(r => {
                const id = r.recordingId || r.id || '';
                const dur = r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '–';
                const size = r.sizeBytes != null ? fmtBytes(r.sizeBytes) : '–';
                const segs = r.segments || [];
                return (
                  <tr key={id}>
                    <td><code className="mono">{id.slice(0, 28)}</code></td>
                    <td className="muted">{r.startedAt ? new Date(r.startedAt).toLocaleString() : '–'}</td>
                    <td>{dur}</td>
                    <td>{size}</td>
                    <td><span className="tag">{r.destination || 'local'}</span></td>
                    <td>
                      <div className="btn-row" style={{ flexWrap: 'wrap', gap: 4 }}>
                        {segs.length === 0
                          ? <span className="muted">–</span>
                          : segs.map((s, i) => (
                              <a key={s.url} className="btn" href={s.url} target="_blank" rel="noreferrer" download>
                                Seg {i + 1}{s.size != null ? ` (${fmtBytes(s.size)})` : ''}
                              </a>
                            ))}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
