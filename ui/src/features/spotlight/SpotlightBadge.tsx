import { useEffect, useState } from 'react';

interface SpotlightInfo {
  featuredCreatorId: string | null;
  featuredSessionId?: string | null;
}

interface SpotlightBadgeProps {
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
  initialSpotlight?: SpotlightInfo | null;
}

export function SpotlightBadge({ onMessage, initialSpotlight }: SpotlightBadgeProps) {
  const [spotlight, setSpotlight] = useState<SpotlightInfo | null>(initialSpotlight ?? null);

  useEffect(() => {
    if (!onMessage) return;
    return onMessage(event => {
      if (event.type === 'spotlight_changed') {
        const creatorId = event.featuredCreatorId as string | null;
        if (creatorId) {
          setSpotlight({
            featuredCreatorId: creatorId,
            featuredSessionId: event.featuredSessionId as string ?? null,
          });
        } else {
          setSpotlight(null);
        }
      }
    });
  }, [onMessage]);

  if (!spotlight?.featuredCreatorId) return null;

  const href = spotlight.featuredSessionId
    ? `/ui/sessions/${spotlight.featuredSessionId}`
    : null;

  return (
    <div className="spotlight-badge" role="complementary" aria-label="Featured creator">
      <span className="spotlight-label">✨ Featured</span>
      <span className="spotlight-creator">{spotlight.featuredCreatorId}</span>
      {href && (
        <a href={href} className="btn small" target="_blank" rel="noreferrer">
          Watch
        </a>
      )}
    </div>
  );
}
