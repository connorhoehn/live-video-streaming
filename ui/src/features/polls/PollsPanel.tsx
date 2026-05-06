import { useCallback, useEffect, useRef, useState } from 'react';

interface PollOption {
  id: string;
  text: string;
}

interface Poll {
  pollId: string;
  question: string;
  options: PollOption[];
  status: 'open' | 'closed';
  tally?: Record<string, number>;
  createdAt: string;
}

interface PollsPanelProps {
  sessionId: string;
  authToken: string;
}

const MAX_OPTIONS = 6;
const MIN_OPTIONS = 2;
const POLL_INTERVAL_MS = 5000;

export function PollsPanel({ sessionId, authToken }: PollsPanelProps) {
  const [polls, setPolls] = useState<Poll[]>([]);
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [duration, setDuration] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` };

  const fetchPolls = useCallback(async () => {
    try {
      const r = await fetch(`/api/sessions/${sessionId}/polls`, { headers });
      if (r.ok) setPolls(await r.json());
    } catch { /* silent */ }
  }, [sessionId, authToken]);

  useEffect(() => {
    fetchPolls();
    timerRef.current = setInterval(fetchPolls, POLL_INTERVAL_MS);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [fetchPolls]);

  const setOption = (idx: number, val: string) =>
    setOptions(opts => opts.map((o, i) => i === idx ? val : o));

  const addOption = () => {
    if (options.length < MAX_OPTIONS) setOptions(o => [...o, '']);
  };

  const removeOption = (idx: number) => {
    if (options.length > MIN_OPTIONS) setOptions(o => o.filter((_, i) => i !== idx));
  };

  const createPoll = async () => {
    const filled = options.filter(o => o.trim());
    if (!question.trim()) { setError('Question required'); return; }
    if (filled.length < MIN_OPTIONS) { setError('At least 2 options required'); return; }
    setError(null);
    setCreating(true);
    try {
      const body: Record<string, unknown> = { question: question.trim(), options: filled };
      if (duration) body.durationSec = parseInt(duration, 10);
      const r = await fetch(`/api/sessions/${sessionId}/polls`, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      if (!r.ok) { const d = await r.json(); throw new Error(d.error || 'Failed'); }
      setQuestion('');
      setOptions(['', '']);
      setDuration('');
      await fetchPolls();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error creating poll');
    } finally {
      setCreating(false);
    }
  };

  const closePoll = async (pollId: string) => {
    try {
      await fetch(`/api/sessions/${sessionId}/polls/${pollId}/close`, { method: 'POST', headers });
      await fetchPolls();
    } catch { /* silent */ }
  };

  return (
    <div className="polls-panel">
      <h3>Polls</h3>

      {/* Create form */}
      <div className="poll-create">
        <label>Question
          <input
            type="text"
            value={question}
            onChange={e => setQuestion(e.target.value)}
            placeholder="Ask your audience…"
            maxLength={200}
          />
        </label>

        <div className="poll-options">
          {options.map((opt, i) => (
            <div key={i} className="poll-option-row">
              <input
                type="text"
                value={opt}
                onChange={e => setOption(i, e.target.value)}
                placeholder={`Option ${i + 1}`}
                maxLength={100}
              />
              {options.length > MIN_OPTIONS && (
                <button className="btn icon" onClick={() => removeOption(i)} aria-label="Remove">×</button>
              )}
            </div>
          ))}
          {options.length < MAX_OPTIONS && (
            <button className="btn small" onClick={addOption}>+ Add option</button>
          )}
        </div>

        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span>Auto-close after</span>
          <input
            type="number"
            value={duration}
            onChange={e => setDuration(e.target.value)}
            placeholder="sec (optional)"
            min={5}
            style={{ width: 120 }}
          />
        </label>

        {error && <div className="error-msg">{error}</div>}

        <button className="btn primary" onClick={createPoll} disabled={creating}>
          {creating ? 'Creating…' : 'Launch Poll'}
        </button>
      </div>

      {/* Live poll list */}
      <div className="poll-list">
        {polls.length === 0 && <p className="muted">No polls yet.</p>}
        {polls.map(poll => (
          <div key={poll.pollId} className={`poll-card ${poll.status}`}>
            <div className="poll-question">{poll.question}</div>
            <div className="poll-options-list">
              {poll.options.map(opt => {
                const votes = poll.tally ? (poll.tally[opt.id] ?? 0) : 0;
                const total = poll.tally ? Object.values(poll.tally).reduce((s, v) => s + v, 0) : 0;
                const pct = total > 0 ? Math.round((votes / total) * 100) : 0;
                return (
                  <div key={opt.id} className="tally-row">
                    <span className="opt-text">{opt.text}</span>
                    <div className="tally-bar-wrap">
                      <div className="tally-bar" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="tally-pct">{pct}% ({votes})</span>
                  </div>
                );
              })}
            </div>
            {poll.status === 'open' && (
              <button className="btn small danger" onClick={() => closePoll(poll.pollId)}>Close Poll</button>
            )}
            {poll.status === 'closed' && <span className="badge closed">Closed</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
