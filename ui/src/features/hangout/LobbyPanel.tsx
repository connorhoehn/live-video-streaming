import { useCallback, useEffect, useRef, useState } from 'react';

interface LobbyRequest {
  userId: string;
  displayName: string;
  requestedAt: string;
  status: 'pending' | 'approved' | 'denied';
  ivsParticipantId?: string;
}

interface LobbyPanelProps {
  sessionId: string;
  authToken?: string;
  /** Channel ARN for real-time lobby_update subscription */
  channelArn?: string;
}

const POLL_MS = 5000;

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function LobbyPanel({ sessionId, authToken: authProp, channelArn }: LobbyPanelProps) {
  const auth = getAuth(authProp);
  const [requests, setRequests] = useState<LobbyRequest[]>([]);
  const [optimistic, setOptimistic] = useState<Record<string, 'approved' | 'denied'>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${auth}`,
  };

  const fetchRequests = useCallback(async () => {
    try {
      const r = await fetch(`/api/sessions/${sessionId}/lobby`, { headers });
      if (!r.ok) return;
      const data = await r.json() as { requests: LobbyRequest[] };
      setRequests(data.requests ?? []);
      // Clear confirmed optimistic updates
      setOptimistic(prev => {
        const next = { ...prev };
        (data.requests ?? []).forEach(req => {
          if (req.status !== 'pending' && next[req.userId]) delete next[req.userId];
        });
        return next;
      });
    } catch { /* silent */ }
  }, [sessionId, auth]);

  // Poll every 5s
  useEffect(() => {
    void fetchRequests();
    timerRef.current = setInterval(fetchRequests, POLL_MS);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [fetchRequests]);

  // Real-time lobby_update from chat WebSocket
  useEffect(() => {
    if (!channelArn) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/api/channels/${encodeURIComponent(channelArn)}/chat?token=${auth}`
    );
    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(ev.data as string) as { type?: string; Type?: string; action?: string };
        const type = (msg.type ?? msg.Type ?? '').toLowerCase();
        if (type === 'lobby_update') void fetchRequests();
      } catch { /* ignore */ }
    });
    return () => ws.close();
  }, [channelArn, auth, fetchRequests]);

  async function handleApprove(userId: string) {
    setOptimistic(prev => ({ ...prev, [userId]: 'approved' }));
    setErrors(prev => { const n = { ...prev }; delete n[userId]; return n; });
    try {
      const r = await fetch(`/api/sessions/${sessionId}/lobby/${encodeURIComponent(userId)}/approve`, {
        method: 'POST', headers,
      });
      if (!r.ok) {
        const d = await r.json() as { error?: string };
        throw new Error(d.error ?? `HTTP ${r.status}`);
      }
      await fetchRequests();
    } catch (e) {
      setOptimistic(prev => { const n = { ...prev }; delete n[userId]; return n; });
      setErrors(prev => ({ ...prev, [userId]: (e as Error).message }));
    }
  }

  async function handleDeny(userId: string) {
    setOptimistic(prev => ({ ...prev, [userId]: 'denied' }));
    setErrors(prev => { const n = { ...prev }; delete n[userId]; return n; });
    try {
      const r = await fetch(`/api/sessions/${sessionId}/lobby/${encodeURIComponent(userId)}/deny`, {
        method: 'POST', headers,
      });
      if (!r.ok) {
        const d = await r.json() as { error?: string };
        throw new Error(d.error ?? `HTTP ${r.status}`);
      }
      await fetchRequests();
    } catch (e) {
      setOptimistic(prev => { const n = { ...prev }; delete n[userId]; return n; });
      setErrors(prev => ({ ...prev, [userId]: (e as Error).message }));
    }
  }

  const pending = requests.filter(r => {
    if (optimistic[r.userId]) return false;
    return r.status === 'pending';
  });

  if (pending.length === 0) {
    return (
      <div className="lobby-panel" aria-label="Lobby approval panel" role="region">
        <h3>Lobby</h3>
        <p className="muted">No pending join requests.</p>
      </div>
    );
  }

  return (
    <div className="lobby-panel" aria-label="Lobby approval panel" role="region">
      <h3>
        Lobby
        <span className="badge" aria-label={`${pending.length} pending`}>{pending.length}</span>
      </h3>

      <ul className="lobby-request-list">
        {pending.map(req => (
          <li key={req.userId} className="lobby-request-item">
            <div className="lobby-request-info">
              <span className="lobby-avatar" aria-hidden="true">
                {req.displayName.charAt(0).toUpperCase()}
              </span>
              <div className="lobby-request-meta">
                <span className="lobby-display-name">{req.displayName}</span>
                <span className="lobby-waited muted">
                  {formatWait(req.requestedAt)}
                </span>
              </div>
            </div>

            {errors[req.userId] && (
              <div className="error-msg" role="alert">
                {errors[req.userId]}
                <button
                  className="btn small"
                  onClick={() => setErrors(prev => { const n = { ...prev }; delete n[req.userId]; return n; })}
                  aria-label="Dismiss error"
                >
                  ×
                </button>
              </div>
            )}

            <div className="lobby-actions">
              <button
                className="btn small primary"
                onClick={() => void handleApprove(req.userId)}
                disabled={!!optimistic[req.userId]}
              >
                Approve
              </button>
              <button
                className="btn small danger"
                onClick={() => void handleDeny(req.userId)}
                disabled={!!optimistic[req.userId]}
              >
                Deny
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatWait(requestedAt: string): string {
  const ms = Date.now() - new Date(requestedAt).getTime();
  if (ms < 60_000) return 'just now';
  const m = Math.floor(ms / 60_000);
  return `${m}m ago`;
}
