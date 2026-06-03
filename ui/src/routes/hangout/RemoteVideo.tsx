import { useEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';

export function RemoteVideo({ stream, muted = false }: { stream: MediaStream; muted?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  // Tracks whether we had to fall back to muted autoplay because the
  // browser's autoplay-with-audio policy blocked an unmuted play(). If so
  // we surface a "click to unmute" affordance — clicking IS a user gesture
  // so a subsequent unmuted play() will succeed.
  const [autoplayMuted, setAutoplayMuted] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    el.muted = muted;
    // Attempt to play unmuted (or with the requested mute state). If the
    // browser blocks unmuted autoplay (no user gesture yet — common when a
    // remote tile materialises before the local user clicks Join), retry
    // with muted=true so the tile at least shows video; the audio resumes
    // when the user clicks the unmute overlay below.
    el.play().catch(() => {
      if (!muted) {
        el.muted = true;
        setAutoplayMuted(true);
        el.play().catch(() => { /* still blocked — nothing more to try */ });
      }
    });
  }, [stream, muted]);

  const handleUnmute = () => {
    const el = ref.current;
    if (!el) return;
    el.muted = false;
    void el.play();
    setAutoplayMuted(false);
  };

  return (
    <div className="relative w-full h-full">
      <video
        ref={ref}
        autoPlay
        playsInline
        muted={muted}
        className="w-full h-full object-cover"
      />
      {autoplayMuted && (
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
