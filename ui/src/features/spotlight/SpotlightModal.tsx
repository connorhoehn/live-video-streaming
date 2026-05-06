import { useCallback, useEffect, useState } from 'react';

interface LiveSession {
  id: string;
  title?: string;
  ownerId?: string;
  viewerCount?: number;
}

interface SpotlightModalProps {
  sessionId: string;
  authToken: string;
  onClose: () => void;
}

export function SpotlightModal({ sessionId, authToken, onClose }: SpotlightModalProps) {
  const [sessions, setSessions] = useState<LiveSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [setting, setSetting] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` };

  const fetchLive = useCallback(async () => {
    try {
      const r = await fetch('/api/sessions?status=LIVE&visibility=public&limit=50', { headers });
      if (r.ok) {
        const data = await r.json();
        setSessions((data.sessions as LiveSession[]).filter(s => s.id !== sessionId));
      }
    } catch { /* silent */ } finally {
      setLoading(false);
    }
  }, [sessionId, authToken]);

  useEffect(() => { fetchLive(); }, [fetchLive]);

  const setSpotlight = async (targetId: string) => {
    setSetting(true);
    setSelected(targetId);
    try {
      await fetch(`/api/sessions/${sessionId}/spotlight`, {
        method: 'PUT', headers,
        body: JSON.stringify({ featuredSessionId: targetId }),
      });
      onClose();
    } catch { /* silent */ } finally {
      setSetting(false);
    }
  };

  return (
    <div className="modal-bg" onMouseDown={e => { if ((e.target as HTMLElement).classList.contains('modal-bg')) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Pick spotlight creator">
        <h2>Spotlight a Creator</h2>
        <p className="muted">Pick a live public session to feature as your spotlight.</p>

        {loading && <p className="muted">Loading live sessions…</p>}

        <div className="spotlight-list">
          {!loading && sessions.length === 0 && <p className="muted">No other live public sessions found.</p>}
          {sessions.map(s => (
            <button
              key={s.id}
              className={`spotlight-option${selected === s.id ? ' selected' : ''}`}
              onClick={() => setSpotlight(s.id)}
              disabled={setting}
            >
              <span className="spot-title">{s.title || s.ownerId || s.id}</span>
              {s.viewerCount != null && (
                <span className="spot-viewers muted">{s.viewerCount} viewers</span>
              )}
            </button>
          ))}
        </div>

        <div className="actions">
          <button className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
