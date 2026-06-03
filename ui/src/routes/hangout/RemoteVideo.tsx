import { useEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';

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
