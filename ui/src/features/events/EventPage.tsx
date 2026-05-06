import { useCallback, useEffect, useRef, useState } from 'react';

type RsvpStatus = 'going' | 'interested' | 'not_going';

interface Session {
  id: string;
  title?: string;
  description?: string;
  ownerId?: string;
  scheduledFor?: string;
  scheduledEndsAt?: string;
  status?: string;
  visibility?: string;
}

interface Rsvp {
  userId: string;
  status: RsvpStatus;
}

interface EventPageProps {
  sessionId: string;
  authToken?: string;
  currentUserId?: string;
}

function formatCountdown(ms: number): string {
  if (ms <= 0) return 'Starting now';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  return `${m}m ${sec}s`;
}

export function EventPage({ sessionId, authToken, currentUserId }: EventPageProps) {
  const [session, setSession] = useState<Session | null>(null);
  const [rsvps, setRsvps] = useState<Rsvp[]>([]);
  const [myRsvp, setMyRsvp] = useState<RsvpStatus | null>(null);
  const [countdown, setCountdown] = useState<string>('');
  const [goingLive, setGoingLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  const fetchSession = useCallback(async () => {
    try {
      const r = await fetch(`/api/sessions/${sessionId}`, { headers });
      if (r.ok) setSession(await r.json());
    } catch { /* silent */ }
  }, [sessionId]);

  const fetchRsvps = useCallback(async () => {
    try {
      const r = await fetch(`/api/sessions/${sessionId}/rsvps?limit=50`, { headers });
      if (r.ok) {
        const data = await r.json();
        setRsvps(data.rsvps ?? data);
        if (currentUserId) {
          const mine = (data.rsvps ?? data).find((rv: Rsvp) => rv.userId === currentUserId);
          setMyRsvp(mine?.status ?? null);
        }
      }
    } catch { /* silent */ }
  }, [sessionId, currentUserId]);

  useEffect(() => {
    fetchSession();
    fetchRsvps();
  }, [fetchSession, fetchRsvps]);

  // Countdown ticker
  useEffect(() => {
    if (!session?.scheduledFor) return;
    const update = () => {
      const ms = new Date(session.scheduledFor!).getTime() - Date.now();
      setCountdown(formatCountdown(ms));
    };
    update();
    timerRef.current = setInterval(update, 1000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [session?.scheduledFor]);

  const upsertRsvp = async (status: RsvpStatus) => {
    if (!authToken) return;
    const prev = myRsvp;
    setMyRsvp(status);
    try {
      await fetch(`/api/sessions/${sessionId}/rsvp`, {
        method: 'POST', headers, body: JSON.stringify({ status }),
      });
      await fetchRsvps();
    } catch {
      setMyRsvp(prev);
    }
  };

  const handleGoLive = async () => {
    if (!authToken) return;
    setGoingLive(true);
    setError(null);
    try {
      const r = await fetch(`/api/sessions/${sessionId}/go-live`, { method: 'POST', headers });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || 'Go live failed');
      }
      await fetchSession();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error');
    } finally {
      setGoingLive(false);
    }
  };

  const isOwner = currentUserId && session?.ownerId === currentUserId;
  const canGoLive = isOwner && session?.status === 'SCHEDULED' &&
    session.scheduledFor && (Date.now() >= new Date(session.scheduledFor).getTime() - 10 * 60 * 1000);
  const goingCount = rsvps.filter(r => r.status === 'going').length;

  if (!session) return <div className="loading muted">Loading event…</div>;

  return (
    <div className="event-page">
      <div className="event-hero">
        <h1 className="event-title">{session.title || 'Untitled Event'}</h1>
        {session.description && <p className="event-desc">{session.description}</p>}
        <div className="event-meta muted">
          Hosted by {session.ownerId} · {goingCount} going
        </div>
      </div>

      {session.scheduledFor && session.status === 'SCHEDULED' && (
        <div className="event-countdown">
          <div className="countdown-label">Starts in</div>
          <div className="countdown-value">{countdown}</div>
        </div>
      )}

      {session.status === 'LIVE' && (
        <div className="event-live-badge">🔴 Live now</div>
      )}

      {/* RSVP buttons */}
      {authToken && session.status === 'SCHEDULED' && (
        <div className="rsvp-bar">
          {(['going', 'interested', 'not_going'] as RsvpStatus[]).map(s => (
            <button
              key={s}
              className={`btn rsvp-btn${myRsvp === s ? ' active' : ''}`}
              onClick={() => upsertRsvp(s)}
            >
              {s === 'going' ? '✓ Going' : s === 'interested' ? '★ Interested' : '✗ Not going'}
            </button>
          ))}
        </div>
      )}

      {/* Add to calendar */}
      <a
        href={`/api/sessions/${sessionId}/ics`}
        className="btn small"
        download={`event-${sessionId}.ics`}
      >
        Add to Calendar
      </a>

      {/* Go Live */}
      {canGoLive && (
        <div className="go-live-section">
          {error && <div className="error-msg">{error}</div>}
          <button className="btn primary large" onClick={handleGoLive} disabled={goingLive}>
            {goingLive ? 'Starting…' : '🔴 Go Live'}
          </button>
        </div>
      )}

      {/* Attendees */}
      {rsvps.length > 0 && (
        <div className="attendees-section">
          <h3>Attendees ({goingCount} going)</h3>
          <div className="attendee-list">
            {rsvps.filter(r => r.status === 'going').map(r => (
              <div key={r.userId} className="attendee-chip">{r.userId}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
