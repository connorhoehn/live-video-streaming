import { useCallback, useEffect, useRef, useState } from 'react';

interface ModerationQueueProps {
  authToken?: string;
}

function getAuth(prop?: string) {
  return prop || localStorage.getItem('admin-bearer') || '';
}

type ModTab = 'reports' | 'strikes' | 'frameflags';

interface Report {
  id: string;
  reporterId: string;
  targetId: string;
  arn?: string;
  reason: string;
  createdAt: string;
}

interface ChatStrike {
  userId: string;
  arn: string;
  count: number;
  lastAt: string;
}

interface FrameFlag {
  id: string;
  sessionId: string;
  reason: string;
  thumbnailUrl?: string;
  flaggedAt: string;
}

function useAuth(prop?: string) {
  return getAuth(prop);
}

function ReportsTab({ auth }: { auth: string }) {
  const headers = { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' };
  const [reports, setReports] = useState<Report[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    fetch('/api/admin/reports?status=pending', { headers })
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((data: Report[]) => setReports(data))
      .catch(() => {})
      .finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);

  useEffect(() => { load(); }, [load]);

  async function dismiss(id: string) {
    await fetch(`/api/admin/reports/${id}/dismiss`, { method: 'POST', headers });
    setReports(r => r.filter(x => x.id !== id));
  }

  async function ban(arn: string | undefined, userId: string) {
    if (!arn) return;
    await fetch(`/api/channels/${encodeURIComponent(arn)}/chat/ban`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ userId }),
    });
  }

  if (loading) return <p className="muted">Loading…</p>;
  if (reports.length === 0) return <p className="muted empty">No pending reports.</p>;

  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="mod-table">
        <thead>
          <tr>
            <th>Reporter</th>
            <th>Target</th>
            <th>Reason</th>
            <th>Time</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {reports.map(r => (
            <tr key={r.id}>
              <td><code>{r.reporterId}</code></td>
              <td><code>{r.targetId}</code></td>
              <td>{r.reason}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{new Date(r.createdAt).toLocaleString()}</td>
              <td className="mod-actions">
                <button className="btn" onClick={() => dismiss(r.id)}>Dismiss</button>
                <button className="btn danger" onClick={() => ban(r.arn, r.targetId)}>Ban</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StrikesTab({ auth }: { auth: string }) {
  const headers = { Authorization: `Bearer ${auth}` };
  const [strikes, setStrikes] = useState<ChatStrike[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    fetch('/api/admin/chat-strikes', { headers })
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((data: ChatStrike[]) => setStrikes(data))
      .catch(() => {})
      .finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);

  useEffect(() => { load(); }, [load]);

  function dismiss(userId: string, arn: string) {
    setStrikes(s => s.filter(x => !(x.userId === userId && x.arn === arn)));
  }

  if (loading) return <p className="muted">Loading…</p>;
  if (strikes.length === 0) return <p className="muted empty">No chat strikes.</p>;

  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="mod-table">
        <thead>
          <tr>
            <th>User ID</th>
            <th>Channel</th>
            <th>Strikes</th>
            <th>Last strike</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {strikes.map(s => (
            <tr key={`${s.userId}-${s.arn}`}>
              <td><code>{s.userId}</code></td>
              <td><code>{s.arn}</code></td>
              <td>{s.count}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{new Date(s.lastAt).toLocaleString()}</td>
              <td className="mod-actions">
                <button className="btn" onClick={() => dismiss(s.userId, s.arn)}>Dismiss</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FrameFlagsTab({ auth }: { auth: string }) {
  const headers = { Authorization: `Bearer ${auth}` };
  const [flags, setFlags] = useState<FrameFlag[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    fetch('/api/admin/frame-flags', { headers })
      .then(r => r.ok ? r.json() : Promise.reject(r))
      .then((data: FrameFlag[]) => setFlags(data))
      .catch(() => {})
      .finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth]);

  useEffect(() => { load(); }, [load]);

  function dismiss(id: string) {
    setFlags(f => f.filter(x => x.id !== id));
  }

  if (loading) return <p className="muted">Loading…</p>;
  if (flags.length === 0) return <p className="muted empty">No frame flags.</p>;

  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="mod-table">
        <thead>
          <tr>
            <th>Thumbnail</th>
            <th>Session</th>
            <th>Reason</th>
            <th>Time</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {flags.map(f => (
            <tr key={f.id}>
              <td>
                {f.thumbnailUrl
                  ? <img src={f.thumbnailUrl} alt="frame" style={{ width: 80, height: 45, objectFit: 'cover', borderRadius: 4, border: '1px solid var(--border)' }} />
                  : <span className="muted">—</span>
                }
              </td>
              <td><code>{f.sessionId}</code></td>
              <td>{f.reason}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{new Date(f.flaggedAt).toLocaleString()}</td>
              <td className="mod-actions">
                <button className="btn" onClick={() => dismiss(f.id)}>Dismiss</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ModerationQueue({ authToken: authProp }: ModerationQueueProps) {
  const auth = useAuth(authProp);
  const [tab, setTab] = useState<ModTab>('reports');
  const wsRef = useRef<WebSocket | null>(null);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(() => setTick(t => t + 1), []);

  useEffect(() => {
    const timer = setInterval(refresh, 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const host = window.location.host;
    const ws = new WebSocket(`ws://${host}/api/admin/events?token=${encodeURIComponent(auth)}`);
    wsRef.current = ws;
    ws.addEventListener('message', e => {
      try {
        const msg = JSON.parse(e.data as string) as { type?: string };
        if (msg.type === 'moderation_event') refresh();
      } catch { /* ignore */ }
    });
    return () => ws.close();
  }, [auth, refresh]);

  const tabs: { id: ModTab; label: string }[] = [
    { id: 'reports', label: 'Reports' },
    { id: 'strikes', label: 'Chat Strikes' },
    { id: 'frameflags', label: 'Frame Flags' },
  ];

  return (
    <div className="moderation-queue">
      <h2 style={{ marginTop: 0 }}>Moderation queue</h2>
      <div className="mod-tabs">
        {tabs.map(t => (
          <button
            key={t.id}
            className={`mod-tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div key={`${tab}-${tick}`}>
        {tab === 'reports' && <ReportsTab auth={auth} />}
        {tab === 'strikes' && <StrikesTab auth={auth} />}
        {tab === 'frameflags' && <FrameFlagsTab auth={auth} />}
      </div>
    </div>
  );
}
