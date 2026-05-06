import { useCallback, useEffect, useRef, useState } from 'react';

interface PollOption {
  id: string;
  text: string;
}

interface ActivePoll {
  pollId: string;
  question: string;
  options: PollOption[];
  status: 'open' | 'closed';
  tally?: Record<string, number>;
}

interface LivePollOverlayProps {
  sessionId: string;
  authToken: string;
  /** Optional: subscribe to chat events for real-time tally updates */
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
}

const DISMISS_AFTER_CLOSE_MS = 10_000;
const POLL_INTERVAL_MS = 4000;

export function LivePollOverlay({ sessionId, authToken, onMessage }: LivePollOverlayProps) {
  const [poll, setPoll] = useState<ActivePoll | null>(null);
  const [voted, setVoted] = useState<string | null>(null); // optionId user voted for
  const [voting, setVoting] = useState(false);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` };

  const fetchActivePoll = useCallback(async () => {
    try {
      const r = await fetch(`/api/sessions/${sessionId}/polls`, { headers });
      if (!r.ok) return;
      const polls: ActivePoll[] = await r.json();
      const open = polls.find(p => p.status === 'open');
      setPoll(open ?? null);
    } catch { /* silent */ }
  }, [sessionId, authToken]);

  useEffect(() => {
    fetchActivePoll();
    pollTimerRef.current = setInterval(fetchActivePoll, POLL_INTERVAL_MS);
    return () => { if (pollTimerRef.current) clearInterval(pollTimerRef.current); };
  }, [fetchActivePoll]);

  // Listen for poll_closed chat event to start dismiss countdown
  useEffect(() => {
    if (!onMessage) return;
    const unsub = onMessage(event => {
      if (event.type === 'poll_closed') {
        setPoll(prev => prev ? { ...prev, status: 'closed', tally: (event.tally as Record<string, number>) ?? prev.tally } : null);
        dismissTimerRef.current = setTimeout(() => setPoll(null), DISMISS_AFTER_CLOSE_MS);
      }
      if (event.type === 'poll_opened') {
        fetchActivePoll();
      }
    });
    return () => { unsub(); if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current); };
  }, [onMessage, fetchActivePoll]);

  const castVote = async (optionId: string) => {
    if (!poll || voted || voting) return;
    setVoting(true);
    setVoted(optionId); // optimistic
    try {
      await fetch(`/api/sessions/${sessionId}/polls/${poll.pollId}/votes`, {
        method: 'POST', headers, body: JSON.stringify({ optionId }),
      });
      await fetchActivePoll();
    } catch {
      // keep optimistic voted state — backend will enforce dedup
    } finally {
      setVoting(false);
    }
  };

  if (!poll) return null;

  const totalVotes = poll.tally ? Object.values(poll.tally).reduce((s, v) => s + v, 0) : 0;

  return (
    <div className="live-poll-overlay" role="complementary" aria-label="Live poll">
      <div className="poll-overlay-question">{poll.question}</div>

      <div className="poll-overlay-options">
        {poll.options.map(opt => {
          const votes = poll.tally?.[opt.id] ?? 0;
          const pct = totalVotes > 0 ? Math.round((votes / totalVotes) * 100) : 0;
          const isVoted = voted === opt.id;
          return (
            <button
              key={opt.id}
              className={`poll-option-btn${isVoted ? ' voted' : ''}${poll.status === 'closed' ? ' disabled' : ''}`}
              onClick={() => castVote(opt.id)}
              disabled={!!voted || poll.status === 'closed' || voting}
            >
              <span className="opt-label">{opt.text}</span>
              {(voted || poll.status === 'closed') && (
                <span className="opt-tally">
                  <span
                    className="opt-bar"
                    style={{ width: `${pct}%` }}
                  />
                  <span className="opt-pct">{pct}%</span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      {poll.status === 'closed' && (
        <div className="poll-closed-badge">Poll closed</div>
      )}
    </div>
  );
}
