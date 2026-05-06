import { useCallback, useRef, useState } from 'react';

interface QaSubmitBoxProps {
  sessionId: string;
  authToken: string;
}

const COOLDOWN_SEC = 30;
const MAX_CHARS = 500;

export function QaSubmitBox({ sessionId, authToken }: QaSubmitBoxProps) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const startCooldown = useCallback(() => {
    setCooldown(COOLDOWN_SEC);
    timerRef.current = setInterval(() => {
      setCooldown(s => {
        if (s <= 1) { clearInterval(timerRef.current!); return 0; }
        return s - 1;
      });
    }, 1000);
  }, []);

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.length > MAX_CHARS) { setError(`Max ${MAX_CHARS} characters`); return; }
    setError(null);
    setBusy(true);
    try {
      const r = await fetch(`/api/sessions/${sessionId}/questions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ text: trimmed }),
      });
      if (r.status === 429) {
        const d = await r.json().catch(() => ({}));
        setError(d.error || 'You can only ask one question per 30 seconds.');
        return;
      }
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || 'Failed to submit');
      }
      setText('');
      startCooldown();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Error submitting question');
    } finally {
      setBusy(false);
    }
  };

  const disabled = busy || cooldown > 0;

  return (
    <div className="qa-submit-box">
      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        placeholder="Ask a question…"
        maxLength={MAX_CHARS}
        rows={3}
        disabled={disabled}
        onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit(); }}
      />
      <div className="qa-submit-footer">
        <span className="char-count muted">{text.length}/{MAX_CHARS}</span>
        <button className="btn primary" onClick={submit} disabled={disabled}>
          {busy ? 'Sending…' : cooldown > 0 ? `Wait ${cooldown}s` : 'Ask'}
        </button>
      </div>
      {error && <div className="error-msg">{error}</div>}
    </div>
  );
}
