import { useEffect, useState } from 'react';

interface QoESession {
  sessionId: string;
  title: string;
  startedAt: string;
  endedAt: string | null;
  avgBitrateBps: number | null;
  droppedFrames: number | null;
  rttMs: number | null;
  peakViewers: number | null;
}

interface QoEHistoryProps {
  authToken?: string;
  days?: number;
}

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

function fmtBitrate(bps: number | null): string {
  if (bps == null) return '—';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function QoEHistory({ authToken: authProp, days = 30 }: QoEHistoryProps) {
  const auth = getAuth(authProp);
  const [sessions, setSessions] = useState<QoESession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    fetch(`/api/me/qoe-history?days=${days}`, {
      headers: { Authorization: `Bearer ${auth}` },
    })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<QoESession[]>;
      })
      .then(data => { if (!cancelled) { setSessions(data); setLoading(false); } })
      .catch(e => { if (!cancelled) { setError((e as Error).message); setLoading(false); } });
    return () => { cancelled = true; };
  }, [auth, days]);

  if (loading) return <div className="qoe-history loading" aria-busy="true">Loading…</div>;
  if (error) return <div className="qoe-history error" role="alert">Failed to load: {error}</div>;
  if (!sessions.length) {
    return (
      <div className="qoe-history empty">
        <p className="muted">No broadcast sessions in the last {days} days.</p>
      </div>
    );
  }

  // Bar chart: avgBitrateBps column
  const maxBps = Math.max(...sessions.map(s => s.avgBitrateBps ?? 0), 1);

  return (
    <div className="qoe-history">
      <h2 className="qoe-title">Stream Quality History <span className="muted">({days}d)</span></h2>

      {/* Bar chart */}
      <div className="qoe-chart" aria-label="Bitrate by session">
        {sessions.map(s => {
          const pct = s.avgBitrateBps != null ? Math.round((s.avgBitrateBps / maxBps) * 100) : 0;
          return (
            <div key={s.sessionId} className="qoe-bar-col" title={s.title || s.sessionId}>
              <div className="qoe-bar-wrap">
                <div
                  className="qoe-bar"
                  style={{ height: `${Math.max(pct, 2)}%` }}
                  aria-label={`${fmtBitrate(s.avgBitrateBps)}`}
                />
              </div>
              <span className="qoe-bar-label">{fmtDate(s.startedAt)}</span>
            </div>
          );
        })}
      </div>

      {/* Table */}
      <div className="qoe-table-wrap">
        <table className="qoe-table">
          <thead>
            <tr>
              <th>Session</th>
              <th>Date</th>
              <th>Avg Bitrate</th>
              <th>Dropped Frames</th>
              <th>RTT</th>
              <th>Peak Viewers</th>
            </tr>
          </thead>
          <tbody>
            {sessions.map(s => (
              <tr key={s.sessionId}>
                <td className="qoe-session-title">{s.title || s.sessionId.slice(0, 8)}</td>
                <td>{fmtDate(s.startedAt)}</td>
                <td>{fmtBitrate(s.avgBitrateBps)}</td>
                <td>{s.droppedFrames != null ? s.droppedFrames.toLocaleString() : '—'}</td>
                <td>{s.rttMs != null ? `${Math.round(s.rttMs)} ms` : '—'}</td>
                <td>{s.peakViewers != null ? s.peakViewers.toLocaleString() : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
