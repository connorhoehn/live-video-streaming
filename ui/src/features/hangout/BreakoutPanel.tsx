import { useCallback, useEffect, useRef, useState } from 'react';

interface BreakoutRoom {
  roomId: string;
  roomName: string;
  sessionId: string | null;
  assignedUserIds: string[];
}

interface BreakoutState {
  parentId: string;
  count: number;
  assignmentMode: string;
  timeLimitMs: number | null;
  startedAt: string | null;
  endedAt: string | null;
  rooms: BreakoutRoom[];
}

interface BreakoutPanelProps {
  sessionId: string;
  userId: string;
  authToken?: string;
  participantIds?: string[];
}

function getAuth(prop?: string) {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function BreakoutPanel({ sessionId, userId, authToken: authProp, participantIds = [] }: BreakoutPanelProps) {
  const auth = getAuth(authProp);
  const headers = { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' };

  const [state, setState] = useState<BreakoutState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [count, setCount] = useState(2);
  const [assignmentMode, setAssignmentMode] = useState<'random' | 'host-pick'>('random');
  const [timeLimitMinutes, setTimeLimitMinutes] = useState<number | ''>('');
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/breakouts`, {
        headers: { Authorization: `Bearer ${auth}` },
      });
      if (res.ok) setState(await res.json() as BreakoutState);
      else if (res.status === 404) setState(null);
    } catch { /* ignore */ }
  }, [sessionId, auth]);

  useEffect(() => {
    void fetchState();
    pollRef.current = setInterval(fetchState, 8000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [fetchState]);

  async function startBreakouts() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/breakouts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          count,
          assignmentMode,
          timeLimitMinutes: timeLimitMinutes || undefined,
          participantIds,
          userId,
        }),
      });
      if (!res.ok) {
        const body = await res.json() as { error?: string };
        throw new Error(body.error || res.statusText);
      }
      const result = await res.json() as BreakoutState;
      setState(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function endAll() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/breakouts/end`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId }),
      });
      if (!res.ok) {
        const body = await res.json() as { error?: string };
        throw new Error(body.error || res.statusText);
      }
      setState(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  const isActive = state && !state.endedAt;

  return (
    <div className="breakout-panel">
      <h3 className="breakout-title">Breakout Rooms</h3>

      {error && <p className="breakout-error" role="alert">{error}</p>}

      {!isActive ? (
        <div className="breakout-config">
          <label className="breakout-label">
            Number of rooms
            <input
              type="number" min={2} max={20} value={count}
              className="breakout-input"
              onChange={e => setCount(Math.max(2, Math.min(20, parseInt(e.target.value, 10) || 2)))}
            />
          </label>

          <label className="breakout-label">
            Assignment
            <select
              value={assignmentMode}
              className="breakout-input"
              onChange={e => setAssignmentMode(e.target.value as 'random' | 'host-pick')}
            >
              <option value="random">Random shuffle</option>
              <option value="host-pick">Host picks</option>
            </select>
          </label>

          <label className="breakout-label">
            Time limit (minutes, optional)
            <input
              type="number" min={1} max={120}
              placeholder="No limit"
              value={timeLimitMinutes}
              className="breakout-input"
              onChange={e => setTimeLimitMinutes(e.target.value === '' ? '' : parseInt(e.target.value, 10))}
            />
          </label>

          <button
            className="breakout-start-btn"
            onClick={startBreakouts}
            disabled={loading}
          >
            {loading ? 'Starting…' : 'Start Breakouts'}
          </button>
        </div>
      ) : (
        <div className="breakout-status">
          <div className="breakout-meta">
            <span className="breakout-mode-badge">{state.assignmentMode}</span>
            {state.timeLimitMs && (
              <span className="breakout-time muted">{state.timeLimitMs / 60000}min limit</span>
            )}
          </div>

          <div className="breakout-rooms">
            {state.rooms.map(room => (
              <div key={room.roomId} className="breakout-room-row">
                <span className="breakout-room-name">{room.roomName}</span>
                <span className="breakout-room-count muted">
                  {room.assignedUserIds.length} participant{room.assignedUserIds.length !== 1 ? 's' : ''}
                </span>
              </div>
            ))}
          </div>

          <button
            className="breakout-end-btn"
            onClick={endAll}
            disabled={loading}
          >
            {loading ? 'Ending…' : 'End All Rooms'}
          </button>
        </div>
      )}
    </div>
  );
}
