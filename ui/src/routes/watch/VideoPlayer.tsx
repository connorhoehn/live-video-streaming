// VideoPlayer — black-letterbox <video> with status overlay (idle/connecting/live/failed).

import { forwardRef } from 'react';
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
  const overlayClass =
    phase === 'live'         ? 'ok' :
    phase === 'connecting'   ? 'info' :
    phase === 'reconnecting' ? 'warn' :
    phase === 'failed'       ? 'err' : '';

  return (
    <div className="watch-player">
      <video ref={ref} autoPlay playsInline controls />
      <div className={`watch-overlay ${overlayClass}`}>{overlayText}</div>
    </div>
  );
});
