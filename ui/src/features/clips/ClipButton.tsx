import { useEffect, useRef } from 'react';
import { useLiveClips } from './useLiveClips';

interface ClipButtonProps {
  sessionId: string;
  authToken: string;
  onToast?: (msg: string, type?: 'success' | 'info' | 'error') => void;
}

export function ClipButton({ sessionId, authToken, onToast }: ClipButtonProps) {
  const { status, cooldown, clip, requestClip } = useLiveClips(sessionId, authToken);
  const prevStatus = useRef(status);

  // Surface toast when clip becomes ready or fails
  useEffect(() => {
    if (prevStatus.current === status) return;
    prevStatus.current = status;
    if (status === 'ready' && clip) {
      onToast?.(`Clip ready! ${clip.playbackUrl ?? ''}`, 'success');
    } else if (status === 'failed') {
      onToast?.('Clip failed — try again', 'error');
    }
  }, [status, clip, onToast]);

  const label =
    status === 'clipping' ? 'Clipping…' :
    cooldown > 0 ? `Clip (${cooldown}s)` :
    'Clip last 10s';

  const disabled = status === 'clipping' || cooldown > 0;

  return (
    <div className="clip-button-wrap">
      <button
        className={`btn clip-btn${status === 'clipping' ? ' busy' : ''}`}
        onClick={requestClip}
        disabled={disabled}
        title="Clip the last 10 seconds"
      >
        {status === 'clipping' && <span className="spinner" aria-hidden="true" />}
        {label}
      </button>

      {status === 'ready' && clip?.playbackUrl && (
        <div className="clip-ready-inline">
          <a href={clip.playbackUrl} target="_blank" rel="noreferrer" className="btn small primary">
            View clip
          </a>
          <button
            className="btn small"
            onClick={() => navigator.clipboard?.writeText(clip.playbackUrl!).catch(() => {})}
          >
            Copy link
          </button>
        </div>
      )}
    </div>
  );
}
