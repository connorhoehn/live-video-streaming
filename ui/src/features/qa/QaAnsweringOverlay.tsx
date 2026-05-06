import { useEffect, useRef, useState } from 'react';

interface AnsweringQuestion {
  questionId: string;
  text: string;
  askerName?: string;
}

interface QaAnsweringOverlayProps {
  /** Chat event messages filtered for qa events, passed in by the parent. */
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
}

export function QaAnsweringOverlay({ onMessage }: QaAnsweringOverlayProps) {
  const [current, setCurrent] = useState<AnsweringQuestion | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!onMessage) return;
    const unsub = onMessage(event => {
      if (event.type === 'question_answering') {
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
        setCurrent({
          questionId: String(event.questionId ?? ''),
          text: String(event.text ?? ''),
          askerName: event.askerName ? String(event.askerName) : undefined,
        });
      } else if (event.type === 'question_answered') {
        // Fade out after a short delay when host marks it answered
        hideTimerRef.current = setTimeout(() => setCurrent(null), 2500);
      }
    });
    return () => { unsub(); if (hideTimerRef.current) clearTimeout(hideTimerRef.current); };
  }, [onMessage]);

  if (!current) return null;

  return (
    <div className="qa-answering-overlay" role="status" aria-live="polite">
      <div className="qa-answering-label">Answering now</div>
      <div className="qa-answering-text">&ldquo;{current.text}&rdquo;</div>
      {current.askerName && (
        <div className="qa-answering-asker muted">— {current.askerName}</div>
      )}
      <button
        className="qa-answering-dismiss"
        aria-label="Dismiss"
        onClick={() => setCurrent(null)}
      >×</button>
    </div>
  );
}
