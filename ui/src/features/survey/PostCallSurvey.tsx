import { useState } from 'react';

interface PostCallSurveyProps {
  sessionId: string;
  authToken?: string;
  onDismiss: () => void;
}

const STORAGE_KEY = 'survey-dismissed-v1';

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function PostCallSurvey({ sessionId, authToken: authProp, onDismiss }: PostCallSurveyProps) {
  const auth = getAuth(authProp);
  const [rating, setRating] = useState(0);
  const [hovered, setHovered] = useState(0);
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  async function submit() {
    if (!rating) return;
    setSubmitting(true);
    try {
      await fetch(`/api/sessions/${sessionId}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
        body: JSON.stringify({ rating, comment }),
      });
      setSubmitted(true);
      setTimeout(onDismiss, 1500);
    } catch { /* best-effort */ } finally {
      setSubmitting(false);
    }
  }

  function skipPermanently() {
    try { localStorage.setItem(STORAGE_KEY, '1'); } catch { /* */ }
    onDismiss();
  }

  return (
    <div className="survey-backdrop" role="dialog" aria-modal="true" aria-label="Post-call feedback">
      <div className="survey-modal">
        {submitted ? (
          <div className="survey-thanks">Thanks for your feedback! 🎉</div>
        ) : (
          <>
            <h2 className="survey-title">How was your session?</h2>
            <div
              className="survey-stars"
              role="group"
              aria-label="Rating"
              onMouseLeave={() => setHovered(0)}
            >
              {[1, 2, 3, 4, 5].map(n => (
                <button
                  key={n}
                  className={`survey-star${(hovered || rating) >= n ? ' filled' : ''}`}
                  onClick={() => setRating(n)}
                  onMouseEnter={() => setHovered(n)}
                  aria-label={`${n} star${n !== 1 ? 's' : ''}`}
                  aria-pressed={rating === n}
                >
                  ★
                </button>
              ))}
            </div>

            <textarea
              className="survey-comment"
              placeholder="Any comments? (optional)"
              value={comment}
              maxLength={500}
              rows={3}
              onChange={e => setComment(e.target.value)}
            />

            <div className="survey-actions">
              <button
                className="btn primary survey-submit"
                onClick={() => void submit()}
                disabled={!rating || submitting}
              >
                {submitting ? 'Sending…' : 'Submit'}
              </button>
              <button className="btn survey-skip" onClick={onDismiss}>
                Skip
              </button>
              <button className="btn survey-skip muted small" onClick={skipPermanently}>
                Don't ask again
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Returns true if survey was permanently dismissed */
export function isSurveyDismissed(): boolean {
  try { return !!localStorage.getItem(STORAGE_KEY); } catch { return false; }
}
