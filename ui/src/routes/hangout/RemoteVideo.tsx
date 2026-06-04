import { useEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';

/**
 * Tile rendered for a peer who exists in the channel but whose WHEP
 * handshake is still in flight (or has failed and is retrying via
 * the next poll tick). Shows a calm "Connecting Bob…" overlay
 * instead of a black square so the user knows somebody is on the
 * way. Matches the Meet pattern of "pop in a tile early, render the
 * stream when ready" — never abrupt.
 */
export function RemoteConnectingTile({ displayName, state }: { displayName: string; state: 'connecting' | 'reconnecting' | 'failed' }) {
  const label = state === 'reconnecting'
    ? `Reconnecting ${displayName}…`
    : state === 'failed'
      ? `${displayName} disconnected`
      : `Connecting ${displayName}…`;
  return (
    <div className="relative w-full h-full bg-[var(--panel-2)] grid place-items-center">
      <div className="flex flex-col items-center gap-3">
        <div className="h-12 w-12 rounded-full bg-[var(--panel-3)] grid place-items-center text-[var(--fg-muted)] text-base font-semibold uppercase">
          {displayName.slice(0, 2)}
        </div>
        <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)]">
          {state !== 'failed' && (
            <svg width="14" height="14" viewBox="0 0 24 24" className="animate-spin" aria-hidden>
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" strokeOpacity="0.25" />
              <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          )}
          {label}
        </div>
      </div>
    </div>
  );
}

export function RemoteVideo({ stream, muted: mutedProp = false }: { stream: MediaStream; muted?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  // `effectiveMuted` is React state so the <video muted={…}> JSX prop
  // matches what the element actually IS. The previous approach
  // (mutating el.muted from inside an effect while the JSX prop stayed
  // muted={false}) caused React's reconciler to flip the DOM attribute
  // back on the next render, killing the autoplay fallback: video played
  // muted for a tick, then React un-muted the element, autoplay-with-audio
  // policy kicked back in, play() never re-fired, audio stayed silent.
  const [effectiveMuted, setEffectiveMuted] = useState(mutedProp);
  // Pill rendered when we had to fall back to muted because unmuted
  // autoplay was blocked. Click counts as a user gesture so the subsequent
  // unmuted play() works.
  const [showUnmutePill, setShowUnmutePill] = useState(false);

  // Keep state in sync if the caller flips the prop.
  useEffect(() => { setEffectiveMuted(mutedProp); }, [mutedProp]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    let cancelled = false;
    el.play().then(() => {
      if (cancelled) return;
      setShowUnmutePill(false);
    }).catch(() => {
      if (cancelled || effectiveMuted) return;
      // Unmuted autoplay blocked. Falling back to muted so video flows.
      setEffectiveMuted(true);
      setShowUnmutePill(true);
    });
    return () => { cancelled = true; };
  }, [stream, effectiveMuted]);

  const handleUnmute = () => {
    setEffectiveMuted(false);
    setShowUnmutePill(false);
    // The state change triggers a re-render where <video muted={false}> is
    // applied; the useEffect above also re-runs and calls play() in the
    // context of this user gesture, so unmuted playback succeeds.
  };

  return (
    <div className="relative w-full h-full">
      <video
        ref={ref}
        autoPlay
        playsInline
        muted={effectiveMuted}
        className="w-full h-full object-cover"
      />
      {showUnmutePill && (
        <button
          type="button"
          onClick={handleUnmute}
          className={cn(
            'absolute bottom-2 left-2 inline-flex items-center gap-1.5',
            'px-2.5 py-1 rounded-full text-xs font-medium',
            'bg-black/70 text-white hover:bg-black/85 transition-colors',
          )}
          aria-label="Click to unmute"
        >
          <span aria-hidden>🔇</span>
          <span>Click to unmute</span>
        </button>
      )}
    </div>
  );
}

export function LocalVideo({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      className="w-full h-full object-cover scale-x-[-1]"
    />
  );
}
