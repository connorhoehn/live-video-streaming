// VideoPlayer — black-letterbox <video> with status overlay (idle/connecting/live/failed).

import { forwardRef } from 'react';
import { cn } from '../../lib/cn';
import type { WhepPhase } from '../../hooks/useWhep';

interface Props {
  phase: WhepPhase;
  error: string | null;
}

export const VideoPlayer = forwardRef<HTMLVideoElement, Props>(function VideoPlayer({ phase, error }, ref) {
  const overlayText =
    phase === 'live'         ? '● live' :
    phase === 'connecting'   ? 'connecting' :
    phase === 'reconnecting' ? 'reconnecting...' :
    phase === 'failed'       ? (error?.slice(0, 80) || 'failed') :
                               'idle';

  return (
    <div className="relative bg-black border border-[var(--border)] rounded-md overflow-hidden flex items-center justify-center aspect-video max-h-[75vh]">
      <video ref={ref} autoPlay playsInline controls className="w-full h-full" />
      <div className={cn(
        'absolute top-3 left-3 bg-black/70 px-2.5 py-1.5 rounded font-mono text-xs leading-tight text-white',
        phase === 'live' && 'bg-[rgba(0,80,0,0.7)] text-[#b9f5c2]',
        phase === 'failed' && 'bg-[rgba(115,0,0,0.85)] text-[#ffb4b4]',
      )}>{overlayText}</div>
    </div>
  );
});
