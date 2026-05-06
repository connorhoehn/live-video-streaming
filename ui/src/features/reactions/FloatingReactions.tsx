import { useEffect, useRef, useState } from 'react';

interface Reaction {
  id: number;
  emoji: string;
  x: number; // % from left
}

interface FloatingReactionsProps {
  /** Subscribe to chat events; returns unsubscribe fn. */
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
}

const MAX_CONCURRENT = 30;
const ANIMATION_DURATION_MS = 3000;
let _nextId = 0;

export function FloatingReactions({ onMessage }: FloatingReactionsProps) {
  const [reactions, setReactions] = useState<Reaction[]>([]);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const addReaction = (emoji: string) => {
    const id = ++_nextId;
    const x = 5 + Math.random() * 85; // 5–90% left
    setReactions(prev => {
      const next = [...prev, { id, emoji, x }];
      return next.length > MAX_CONCURRENT ? next.slice(next.length - MAX_CONCURRENT) : next;
    });
    const timer = setTimeout(() => {
      setReactions(prev => prev.filter(r => r.id !== id));
      timersRef.current.delete(id);
    }, ANIMATION_DURATION_MS + 100);
    timersRef.current.set(id, timer);
  };

  useEffect(() => {
    if (!onMessage) return;
    const unsub = onMessage(event => {
      if (event.type === 'reaction_sent' && typeof event.emoji === 'string') {
        addReaction(event.emoji);
      }
    });
    return () => {
      unsub();
      timersRef.current.forEach(t => clearTimeout(t));
      timersRef.current.clear();
    };
  }, [onMessage]);

  if (reactions.length === 0) return null;

  return (
    <div className="floating-reactions" aria-hidden="true">
      {reactions.map(r => (
        <span
          key={r.id}
          className="floating-emoji"
          style={{
            left: `${r.x}%`,
            animationDuration: `${ANIMATION_DURATION_MS}ms`,
          }}
        >
          {r.emoji}
        </span>
      ))}
    </div>
  );
}
