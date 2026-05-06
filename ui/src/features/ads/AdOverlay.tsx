import { useEffect, useRef, useState } from 'react';

interface AdCreative {
  creativeId: string;
  imageUrl?: string;
  ctaText?: string;
  ctaUrl?: string;
  durationMs: number;
}

interface AdOverlayProps {
  sessionId?: string;
  authToken?: string;
  /** HLS TextTrack — passed in so we can subscribe to cue events */
  textTrack?: TextTrack | null;
  /** Subscribe to chat events (WebRTC path); returns unsubscribe fn */
  onMessage?: (handler: (event: { type: string; [k: string]: unknown }) => void) => () => void;
}

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

export function AdOverlay({ sessionId, authToken: authProp, textTrack, onMessage }: AdOverlayProps) {
  const auth = getAuth(authProp);
  const [ad, setAd] = useState<AdCreative | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingClickRef = useRef(false);

  function showAd(creative: AdCreative) {
    setAd(creative);
    setDismissed(false);
    if (dismissTimer.current) clearTimeout(dismissTimer.current);
    dismissTimer.current = setTimeout(() => {
      setAd(null);
      setDismissed(false);
    }, creative.durationMs);
  }

  // HLS path: subscribe to TextTrack cues for timed metadata
  useEffect(() => {
    if (!textTrack) return;
    function onCueChange() {
      if (!textTrack) return;
      const activeCues = textTrack.activeCues;
      if (!activeCues || activeCues.length === 0) return;
      for (let i = 0; i < activeCues.length; i++) {
        const cue = activeCues[i] as VTTCue;
        try {
          const data = JSON.parse(cue.text) as {
            type?: string; creativeId?: string; imageUrl?: string;
            ctaText?: string; ctaUrl?: string; durationMs?: number;
          };
          if (data.type === 'ad_overlay' && data.creativeId) {
            showAd({
              creativeId: data.creativeId,
              imageUrl: data.imageUrl,
              ctaText: data.ctaText,
              ctaUrl: data.ctaUrl,
              durationMs: data.durationMs ?? 15000,
            });
          }
        } catch { /* not JSON — ignore */ }
      }
    }
    textTrack.addEventListener('cuechange', onCueChange);
    return () => { textTrack.removeEventListener('cuechange', onCueChange); };
  }, [textTrack]);

  // WebRTC path: subscribe to chat `ad_overlay` events
  useEffect(() => {
    if (!onMessage) return;
    return onMessage(event => {
      if (event.type === 'ad_overlay') {
        const creativeId = String(event.creativeId ?? '');
        const durationMs = typeof event.durationMs === 'number' ? event.durationMs : 15000;
        if (!creativeId) return;
        showAd({
          creativeId,
          imageUrl: event.imageUrl ? String(event.imageUrl) : undefined,
          ctaText: event.ctaText ? String(event.ctaText) : undefined,
          ctaUrl: event.ctaUrl ? String(event.ctaUrl) : undefined,
          durationMs,
        });
      }
    });
  }, [onMessage]);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => { if (dismissTimer.current) clearTimeout(dismissTimer.current); };
  }, []);

  async function handleClick() {
    if (!ad || !sessionId || pendingClickRef.current) return;
    pendingClickRef.current = true;
    try {
      const r = await fetch(`/api/sessions/${sessionId}/promo/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
        body: JSON.stringify({ creativeId: ad.creativeId }),
      });
      if (r.ok) {
        const data = await r.json() as { ctaUrl?: string };
        if (data.ctaUrl) window.open(data.ctaUrl, '_blank', 'noopener,noreferrer');
        else if (ad.ctaUrl) window.open(ad.ctaUrl, '_blank', 'noopener,noreferrer');
      }
    } catch { /* best-effort */ } finally {
      pendingClickRef.current = false;
    }
    setAd(null);
  }

  if (!ad || dismissed) return null;

  return (
    <div className="ad-overlay" role="complementary" aria-label="Advertisement">
      {ad.imageUrl && (
        <img
          src={ad.imageUrl}
          alt="Advertisement"
          className="ad-image"
          onClick={() => void handleClick()}
        />
      )}

      <div className="ad-footer">
        <span className="ad-label">Ad</span>
        {ad.ctaText && (
          <button className="btn primary ad-cta" onClick={() => void handleClick()}>
            {ad.ctaText}
          </button>
        )}
        <button
          className="btn icon-btn ad-dismiss"
          onClick={() => { setDismissed(true); setAd(null); }}
          aria-label="Close ad"
        >
          ×
        </button>
      </div>
    </div>
  );
}
