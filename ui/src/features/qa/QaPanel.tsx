import { useCallback, useEffect, useRef, useState } from 'react';

type QStatus = 'pending' | 'answering' | 'answered';

interface Question {
  id: string;
  text: string;
  askerName?: string;
  status: QStatus;
  createdAt: string;
}

interface QaPanelProps {
  sessionId: string;
  authToken: string;
}

const TABS: QStatus[] = ['pending', 'answering', 'answered'];
const POLL_MS = 5000;

export function QaPanel({ sessionId, authToken }: QaPanelProps) {
  const [questions, setQuestions] = useState<Question[]>([]);
  const [tab, setTab] = useState<QStatus>('pending');
  const [optimistic, setOptimistic] = useState<Record<string, QStatus>>({});
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` };

  const fetchQuestions = useCallback(async () => {
    try {
      const r = await fetch(`/api/sessions/${sessionId}/questions`, { headers });
      if (r.ok) {
        const data: Question[] = await r.json();
        setQuestions(data);
        // Clear optimistic overrides for questions now confirmed server-side
        setOptimistic(prev => {
          const next = { ...prev };
          data.forEach(q => { if (next[q.id] === q.status) delete next[q.id]; });
          return next;
        });
      }
    } catch { /* silent */ }
  }, [sessionId, authToken]);

  useEffect(() => {
    fetchQuestions();
    timerRef.current = setInterval(fetchQuestions, POLL_MS);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [fetchQuestions]);

  const updateStatus = async (qid: string, status: QStatus) => {
    // Optimistic
    setOptimistic(prev => ({ ...prev, [qid]: status }));
    try {
      const r = await fetch(`/api/sessions/${sessionId}/questions/${qid}/status`, {
        method: 'POST', headers, body: JSON.stringify({ status }),
      });
      if (!r.ok) {
        // Rollback
        setOptimistic(prev => { const n = { ...prev }; delete n[qid]; return n; });
      } else {
        await fetchQuestions();
      }
    } catch {
      setOptimistic(prev => { const n = { ...prev }; delete n[qid]; return n; });
    }
  };

  const visible = questions
    .map(q => ({ ...q, status: optimistic[q.id] ?? q.status }))
    .filter(q => q.status === tab)
    .sort((a, b) => a.createdAt > b.createdAt ? 1 : -1);

  return (
    <div className="qa-panel">
      <h3>Q&amp;A</h3>

      <div className="tab-bar">
        {TABS.map(t => (
          <button
            key={t}
            className={`tab-btn${tab === t ? ' active' : ''}`}
            onClick={() => setTab(t)}
          >
            {t.charAt(0).toUpperCase() + t.slice(1)}
            {' '}
            <span className="badge">{questions.filter(q => (optimistic[q.id] ?? q.status) === t).length}</span>
          </button>
        ))}
      </div>

      <div className="qa-list">
        {visible.length === 0 && <p className="muted">No {tab} questions.</p>}
        {visible.map(q => (
          <div key={q.id} className={`qa-item ${q.status}`}>
            <div className="qa-text">{q.text}</div>
            {q.askerName && <div className="qa-asker muted">— {q.askerName}</div>}
            <div className="qa-actions">
              {q.status === 'pending' && (
                <button className="btn small primary" onClick={() => updateStatus(q.id, 'answering')}>
                  Answer Now
                </button>
              )}
              {q.status === 'answering' && (
                <button className="btn small" onClick={() => updateStatus(q.id, 'answered')}>
                  Mark Answered
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
