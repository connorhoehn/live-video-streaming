import { useEffect, useRef, useState } from 'react';

interface TypingUser {
  userId: string;
  displayName: string;
  expiresAt: number;
}

interface PresenceIndicatorProps {
  /** WS chat instance or a callback to subscribe to presence events */
  onMessage: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
  localUserId?: string;
}

const TYPING_TTL_MS = 4000;

function formatTyping(users: TypingUser[]): string {
  if (!users.length) return '';
  if (users.length === 1) return `${users[0].displayName} is typing…`;
  if (users.length === 2) return `${users[0].displayName} and ${users[1].displayName} are typing…`;
  return `${users[0].displayName} and ${users.length - 1} others are typing…`;
}

export function PresenceIndicator({ onMessage, localUserId }: PresenceIndicatorProps) {
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const gcRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    const unsub = onMessage(event => {
      const type = String(event.type ?? '').toLowerCase();
      const attrs = event.Attributes ?? event.attributes ?? event;
      const evtName = String((attrs as Record<string, unknown>)?.event ?? '').toUpperCase();
      if (type !== 'message' && evtName !== 'PRESENCE_UPDATE') return;
      if (evtName !== 'PRESENCE_UPDATE') return;

      const userId = String((attrs as Record<string, unknown>)?.userId ?? '');
      const displayName = String((attrs as Record<string, unknown>)?.displayName ?? userId);
      const typing = String((attrs as Record<string, unknown>)?.typing) === 'true';

      if (userId === localUserId) return;

      setTypingUsers(prev => {
        const filtered = prev.filter(u => u.userId !== userId);
        if (!typing) return filtered;
        return [...filtered, { userId, displayName, expiresAt: Date.now() + TYPING_TTL_MS }];
      });
    });
    return unsub;
  }, [onMessage, localUserId]);

  // GC expired typing indicators
  useEffect(() => {
    gcRef.current = setInterval(() => {
      const now = Date.now();
      setTypingUsers(prev => prev.filter(u => u.expiresAt > now));
    }, 1000);
    return () => { if (gcRef.current) clearInterval(gcRef.current); };
  }, []);

  const label = formatTyping(typingUsers);
  if (!label) return null;

  return (
    <div className="presence-indicator" aria-live="polite" aria-atomic="true">
      <span className="presence-dots" aria-hidden="true">
        <span /><span /><span />
      </span>
      <span className="presence-text">{label}</span>
    </div>
  );
}

/** Hook: returns a sendTyping function that throttles to 1 event per 3s */
export function useTypingEmitter(
  sendFn: (data: object) => void,
  throttleMs = 3000
): () => void {
  const lastRef = useRef(0);
  return () => {
    const now = Date.now();
    if (now - lastRef.current < throttleMs) return;
    lastRef.current = now;
    sendFn({ Action: 'PRESENCE_UPDATE', status: 'active', typing: true });
  };
}
