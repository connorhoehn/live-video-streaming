import { useEffect, useRef, useState } from 'react';

interface Caption {
  id: number;
  text: string;
  speaker?: string;
}

interface CaptionsOverlayProps {
  /** Subscribe to chat events; returns unsubscribe fn. */
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
  /** Initial captions-enabled state; updated by captions_toggled events. */
  initialEnabled?: boolean;
}

const MAX_LINES = 3;
let _captionId = 0;

export function CaptionsOverlay({ onMessage, initialEnabled = true }: CaptionsOverlayProps) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [captions, setCaptions] = useState<Caption[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!onMessage) return;
    const unsub = onMessage(event => {
      if (event.type === 'captions_toggled') {
        setEnabled(!!(event.captionsEnabled ?? event.enabled));
        return;
      }
      if (event.type === 'caption' && typeof event.text === 'string') {
        const id = ++_captionId;
        const caption: Caption = {
          id,
          text: event.text,
          speaker: event.participantId ? String(event.participantId) : undefined,
        };
        setCaptions(prev => {
          const next = [...prev, caption];
          return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
        });
      }
    });
    return unsub;
  }, [onMessage]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [captions]);

  if (!enabled || captions.length === 0) return null;

  return (
    <div className="captions-overlay" aria-live="polite" role="region" aria-label="Live captions">
      {captions.map((c, i) => (
        <div
          key={c.id}
          className={`caption-line${i === captions.length - 1 ? ' current' : ' previous'}`}
        >
          {c.speaker && <span className="caption-speaker">{c.speaker}: </span>}
          {c.text}
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  );
}
