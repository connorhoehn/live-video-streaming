import { useEffect, useRef, useState } from 'react';

interface RaidEvent {
  type: 'raid_announced';
  targetSessionId: string;
  targetTitle?: string;
  viewerCount?: number;
  message?: string | null;
}

interface RaidOverlayProps {
  /** Called when the viewer opts in (or the timer expires). Navigate to target session. */
  onJoin: (targetSessionId: string) => void;
  /** Called when the viewer opts out. */
  onDecline?: () => void;
  /** Seconds before auto-redirect. Default 10. */
  countdownSec?: number;
  /** Fired by the parent when a raid_announced chat event arrives. */
  event: RaidEvent | null;
}

export function RaidOverlay({ event, onJoin, onDecline, countdownSec = 10 }: RaidOverlayProps) {
  const [remaining, setRemaining] = useState(countdownSec);
  const [dismissed, setDismissed] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const eventRef = useRef(event);

  // Reset when a new raid event arrives
  useEffect(() => {
    if (!event) return;
    eventRef.current = event;
    setRemaining(countdownSec);
    setDismissed(false);

    intervalRef.current = setInterval(() => {
      setRemaining(r => {
        if (r <= 1) {
          clearInterval(intervalRef.current!);
          onJoin(event.targetSessionId);
          return 0;
        }
        return r - 1;
      });
    }, 1000);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [event, countdownSec, onJoin]);

  if (!event || dismissed) return null;

  function handleJoin() {
    if (intervalRef.current) clearInterval(intervalRef.current);
    onJoin(event!.targetSessionId);
  }

  function handleDecline() {
    if (intervalRef.current) clearInterval(intervalRef.current);
    setDismissed(true);
    onDecline?.();
  }

  const title = event.targetTitle || event.targetSessionId;

  return (
    <div className="raid-overlay" role="alertdialog" aria-live="assertive" aria-label="Raid announced">
      <div className="raid-overlay-card">
        <div className="raid-icon" aria-hidden="true">⚔️</div>
        <p className="raid-heading">Joining raid to <strong>{title}</strong>…</p>
        {event.message && <p className="raid-msg muted">{event.message}</p>}
        {(event.viewerCount != null && event.viewerCount > 0) && (
          <p className="raid-count muted">{event.viewerCount} viewer{event.viewerCount !== 1 ? 's' : ''} raiding</p>
        )}
        <div className="raid-countdown" aria-label={`Auto-joining in ${remaining} seconds`}>
          <svg className="raid-ring" viewBox="0 0 36 36" aria-hidden="true">
            <circle className="raid-ring-bg" cx="18" cy="18" r="15.9" />
            <circle
              className="raid-ring-fill"
              cx="18" cy="18" r="15.9"
              strokeDasharray={`${(remaining / countdownSec) * 100} 100`}
            />
          </svg>
          <span className="raid-countdown-num">{remaining}</span>
        </div>
        <div className="raid-actions">
          <button className="raid-join-btn" onClick={handleJoin}>Join Now</button>
          <button className="raid-decline-btn" onClick={handleDecline}>Stay Here</button>
        </div>
      </div>
    </div>
  );
}

/**
 * Hook to subscribe to raid_announced events from the chat WebSocket.
 * `onMessage` should be the raw message event handler prop from the chat WS.
 */
export function useRaidEvent(
  subscribe: (handler: (data: Record<string, unknown>) => void) => () => void
): RaidEvent | null {
  const [event, setEvent] = useState<RaidEvent | null>(null);

  useEffect(() => {
    return subscribe((data) => {
      if (data.type === 'raid_announced' && typeof data.targetSessionId === 'string') {
        setEvent(data as unknown as RaidEvent);
      }
    });
  }, [subscribe]);

  return event;
}
