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

  const btnLink = 'inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] cursor-pointer no-underline hover:bg-[var(--row-hover)] hover:border-[#3a414d]';
  const emptyState = 'py-10 px-5 text-center text-[var(--muted)] bg-[var(--panel)] border border-[var(--border)] rounded-md';

  return (
    <>
      <div className="flex gap-2 mb-3 items-center flex-wrap">
        <select style={{ minWidth: 280 }} value={arn} onChange={e => setArn(e.target.value)}>
          <option value="">— select a channel —</option>
          {channels.channels.map(ch => (
            <option key={ch.arn} value={ch.arn}>{ch.name || shortArn(ch.arn)}</option>
          ))}
        </select>
        <Button variant="ghost" size="sm" onClick={() => void load()}>Refresh</Button>
        <span className="text-[var(--muted)] text-xs">{status}</span>
        <span className="flex-1" />
      </div>

      {!arn ? (
        <div className={emptyState}>
          <h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">Select a channel</h3>
          <p className="m-0">Choose a channel above to view its recordings.</p>
        </div>
      ) : err ? (
        <div className={emptyState}><h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">Error</h3><p className="m-0">{err}</p></div>
      ) : !recs ? (
        <div className={emptyState}><p className="m-0">Loading…</p></div>
      ) : recs.length === 0 ? (
        <div className={emptyState}>
          <h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">No recordings</h3>
          <p className="m-0">Enable recording in the channel's configuration and start publishing to create recordings.</p>
        </div>
      ) : (
        <table className="bg-[var(--panel)] border border-[var(--border)] rounded-md overflow-hidden [&_th]:bg-[var(--panel2)] [&_th]:font-semibold [&_th]:text-xs [&_th]:uppercase [&_th]:text-[var(--muted)] [&_th]:tracking-wider [&_th]:px-2.5 [&_th]:py-2 [&_th]:text-left [&_th]:border-b [&_th]:border-[var(--border)] [&_td]:px-2.5 [&_td]:py-2 [&_td]:text-left [&_td]:border-b [&_td]:border-[var(--border)] [&_td]:align-middle [&_tbody_tr:nth-child(even)]:bg-[var(--panel2)] [&_tbody_tr:hover]:bg-[var(--row-hover)] [&_tbody_tr:last-child_td]:border-b-0">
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
                  <td><code className="font-mono">{id.slice(0, 28)}</code></td>
                  <td className="text-[var(--muted)] text-xs">{r.startedAt ? new Date(r.startedAt).toLocaleString() : '–'}</td>
                  <td>{dur}</td>
                  <td>{size}</td>
                  <td><span className="inline-block px-1.5 py-px bg-[var(--panel2)] border border-[var(--border)] rounded-[3px] text-[11px] text-[var(--muted)]">{r.destination || 'local'}</span></td>
                  <td>
                    <div className="flex gap-1 flex-wrap">
                      {segs.length === 0
                        ? <span className="text-[var(--muted)] text-xs">–</span>
                        : segs.map((s, i) => (
                            <a key={s.url} className={btnLink} href={s.url} target="_blank" rel="noreferrer" download>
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
      )}
    </>
  );
}
