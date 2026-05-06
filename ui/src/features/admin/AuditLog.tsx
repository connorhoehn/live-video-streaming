import { useCallback, useEffect, useRef, useState } from 'react';

interface AuditLogProps {
  authToken?: string;
}

function getAuth(prop?: string) {
  return prop || localStorage.getItem('admin-bearer') || '';
}

type ActionType = 'all' | 'moderation' | 'admin' | 'system';

interface AuditEntry {
  id: string;
  time: string;
  actorId?: string;
  actionType: string;
  sessionId?: string;
  targetId?: string;
  details?: unknown;
}

interface AuditResponse {
  entries: AuditEntry[];
  nextCursor?: string;
}

interface Filters {
  actorId: string;
  sessionId: string;
  actionType: ActionType;
  since: string;
  until: string;
}

function buildQuery(filters: Filters, cursor?: string) {
  const p = new URLSearchParams();
  if (filters.actorId) p.set('actorId', filters.actorId);
  if (filters.sessionId) p.set('sessionId', filters.sessionId);
  if (filters.actionType !== 'all') p.set('actionType', filters.actionType);
  if (filters.since) p.set('since', filters.since);
  if (filters.until) p.set('until', filters.until);
  if (cursor) p.set('cursor', cursor);
  return p.toString() ? `?${p.toString()}` : '';
}

function DetailsCell({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false);
  if (value == null) return <span className="muted">—</span>;
  return (
    <span>
      <button className="audit-details-toggle" onClick={() => setOpen(o => !o)}>
        {open ? 'hide' : 'show'}
      </button>
      {open && (
        <pre style={{ margin: '4px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
          {JSON.stringify(value, null, 2)}
        </pre>
      )}
    </span>
  );
}

export function AuditLog({ authToken: authProp }: AuditLogProps) {
  const auth = getAuth(authProp);
  const headers = { Authorization: `Bearer ${auth}` };

  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [filters, setFilters] = useState<Filters>({
    actorId: '',
    sessionId: '',
    actionType: 'all',
    since: '',
    until: '',
  });
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchEntries = useCallback(async (append = false, cursor?: string) => {
    setLoading(true);
    try {
      const qs = buildQuery(filters, cursor);
      const r = await fetch(`/api/admin/audit-log${qs}`, { headers });
      if (!r.ok) return;
      const data = await r.json() as AuditResponse;
      setEntries(prev => append ? [...prev, ...data.entries] : data.entries);
      setNextCursor(data.nextCursor);
    } finally {
      setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, filters]);

  useEffect(() => {
    fetchEntries(false);
    timerRef.current = setInterval(() => fetchEntries(false), 30_000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [fetchEntries]);

  function applyFilters(e: React.FormEvent) {
    e.preventDefault();
    fetchEntries(false);
  }

  return (
    <div className="audit-log">
      <h2 style={{ marginTop: 0 }}>Audit log</h2>
      <form className="audit-filters" onSubmit={applyFilters}>
        <input
          className="settings-input"
          placeholder="Actor ID"
          value={filters.actorId}
          onChange={e => setFilters(f => ({ ...f, actorId: e.target.value }))}
        />
        <input
          className="settings-input"
          placeholder="Session ID"
          value={filters.sessionId}
          onChange={e => setFilters(f => ({ ...f, sessionId: e.target.value }))}
        />
        <select
          value={filters.actionType}
          onChange={e => setFilters(f => ({ ...f, actionType: e.target.value as ActionType }))}
        >
          <option value="all">All types</option>
          <option value="moderation">Moderation</option>
          <option value="admin">Admin</option>
          <option value="system">System</option>
        </select>
        <input
          type="date"
          value={filters.since}
          onChange={e => setFilters(f => ({ ...f, since: e.target.value }))}
          title="Since"
        />
        <input
          type="date"
          value={filters.until}
          onChange={e => setFilters(f => ({ ...f, until: e.target.value }))}
          title="Until"
        />
        <button className="btn primary" type="submit">Filter</button>
      </form>

      {loading && entries.length === 0 && <p className="muted">Loading…</p>}

      {entries.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table className="audit-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Session</th>
                <th>Target</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(e => (
                <tr key={e.id} className="audit-row">
                  <td style={{ whiteSpace: 'nowrap' }}>{new Date(e.time).toLocaleString()}</td>
                  <td><code>{e.actorId ?? '—'}</code></td>
                  <td>{e.actionType}</td>
                  <td><code>{e.sessionId ?? '—'}</code></td>
                  <td><code>{e.targetId ?? '—'}</code></td>
                  <td><DetailsCell value={e.details} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {entries.length === 0 && !loading && <p className="muted empty">No entries found.</p>}

      {nextCursor && (
        <div style={{ marginTop: 12 }}>
          <button
            className="btn"
            disabled={loading}
            onClick={() => fetchEntries(true, nextCursor)}
          >
            {loading ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
    </div>
  );
}
