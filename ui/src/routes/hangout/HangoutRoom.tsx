import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { Button } from '@connorhoehn/ui-components/shared';
import {
  HangoutLayout,
  type HangoutLayoutParticipant,
} from '@connorhoehn/ui-components/video';

import { api } from '../../lib/api';
import { cn } from '../../lib/cn';
import { useUI } from '../../components/UIProvider';
import { useStudioPublisher } from '../../hooks/useStudioPublisher';
import { useChannelParticipants } from '../../hooks/useChannelParticipants';
import { RemoteVideo } from './RemoteVideo';
import { useHangoutPhase, type HangoutPhase } from './useHangoutPhase';
import { useActiveSpeaker } from './useActiveSpeaker';
import { useHangoutDebug } from './useHangoutDebug';
import { HangoutDebugPanel } from './HangoutDebugPanel';

const TILE_VIDEO_CLASS = 'w-full h-full object-cover';

export function HangoutRoom() {
  const { arn = '' } = useParams<{ arn: string }>();
  const navigate = useNavigate();
  const { notify } = useUI();

  const localVideoRef = useRef<HTMLVideoElement>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const [, forceRender] = useState(0);

  const localParticipantId = useMemo(
    () => (typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `hangout-${Date.now()}`),
    [],
  );

  const displayName = useMemo(
    () => `You (${localParticipantId.slice(0, 6)})`,
    [localParticipantId],
  );

  const [channelName, setChannelName] = useState<string>('');

  useEffect(() => {
    if (!arn) return;
    let cancelled = false;
    api.listChannels()
      .then(list => {
        if (cancelled) return;
        const ch = list.find(c => c.arn === arn);
        setChannelName(ch?.name || arn.split('/').pop() || arn);
      })
      .catch(() => { /* no-op — header just falls back to arn */ });
    return () => { cancelled = true; };
  }, [arn]);

  const { state, captureAndStart, stop, togglePause, setAudio } = useStudioPublisher({
    selectedArn: arn,
    recEnabled: false,
    videoRef: localVideoRef,
    localParticipantId,
  });

  useEffect(() => {
    const id = window.setInterval(() => {
      const stream = localVideoRef.current?.srcObject;
      const nextStream = stream instanceof MediaStream ? stream : null;
      if (nextStream !== localStreamRef.current) {
        localStreamRef.current = nextStream;
        forceRender(n => n + 1);
      }
    }, 500);
    return () => window.clearInterval(id);
  }, []);

  const remoteParticipants = useChannelParticipants(
    state.publishing ? arn : '',
    localParticipantId,
  );

  const speakerSources = useMemo(
    () => remoteParticipants.map(p => ({ id: p.id, stream: p.stream })),
    [remoteParticipants],
  );
  const activeSpeakerId = useActiveSpeaker(speakerSources);

  const phase = useHangoutPhase(state);

  const [debugOpen, setDebugOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'd' && (e.metaKey || e.ctrlKey) && e.shiftKey) {
        e.preventDefault();
        setDebugOpen(v => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const debug = useHangoutDebug({
    arn,
    localParticipantId,
    phase,
    state,
    remotes: remoteParticipants,
    activeSpeakerId,
  });

  const localTile = useMemo<HangoutLayoutParticipant>(() => ({
    id: localParticipantId,
    displayName,
    isLocal: true,
    isMuted: !state.audio,
    videoElement: (
      <video
        ref={localVideoRef}
        autoPlay
        playsInline
        muted
        className={cn(TILE_VIDEO_CLASS, 'scale-x-[-1]')}
      />
    ),
  }), [localParticipantId, displayName, state.audio]);

  const remoteTiles = useMemo<HangoutLayoutParticipant[]>(() => remoteParticipants.map(rp => ({
    id: rp.id,
    displayName: rp.id.slice(0, 6),
    isMuted: !rp.hasAudio,
    videoElement: <RemoteVideo stream={rp.stream} />,
  })), [remoteParticipants]);

  // Equal-tile grid: include local as a peer in the participants array
  // (instead of HangoutLayout's localParticipant prop which demotes the
  // local user to a small PiP overlay at N≤2). For a hangout this is the
  // expected layout — you're a tile like anyone else, not a corner card.
  const allTiles = useMemo<HangoutLayoutParticipant[]>(
    () => [localTile, ...remoteTiles],
    [localTile, remoteTiles],
  );

  const leave = useCallback(async () => {
    await stop();
    navigate('/hangout');
  }, [stop, navigate]);

  const handleToggleMute = useCallback(() => {
    setAudio(!state.audio);
    notify(state.audio ? 'Microphone muted' : 'Microphone unmuted', 'info');
  }, [setAudio, state.audio, notify]);

  const handleToggleCamera = useCallback(() => {
    togglePause();
  }, [togglePause]);

  return (
    <div className="flex flex-col h-full min-h-0 bg-[var(--bg)] text-[var(--fg)]">
      <RoomHeader
        channelName={channelName || arn}
        phase={phase}
        remoteCount={remoteParticipants.length}
        onLeave={() => void leave()}
        debugOpen={debugOpen}
        onToggleDebug={() => setDebugOpen(v => !v)}
        ghostCount={debug.ghostProducerIds.length}
      />

      <div className="relative flex-1 min-h-0 p-4">
        <HangoutLayout
          participants={allTiles}
          localParticipant={null}
          activeSpeakerId={activeSpeakerId}
          className="h-full"
        />

        <PhaseBanner
          phase={phase}
          onLeave={() => void leave()}
          onRetry={() => { void captureAndStart(); }}
          errorMsg={state.phase === 'error' ? 'Publishing failed — check console for SFU error.' : null}
        />

        {phase === 'idle' && !state.publishing && (
          <div className="absolute inset-0 grid place-items-center bg-black/40 backdrop-blur-sm">
            <Button
              variant="primary"
              size="md"
              onClick={() => { void captureAndStart(); }}
            >
              Join hangout
            </Button>
          </div>
        )}

        {debugOpen && <HangoutDebugPanel snap={debug} onClose={() => setDebugOpen(false)} />}
      </div>

      <ControlsBar
        isMuted={!state.audio}
        isCameraOn={!state.paused}
        onToggleMute={handleToggleMute}
        onToggleCamera={handleToggleCamera}
        onLeave={() => void leave()}
        disabled={phase === 'failed' || phase === 'ended'}
      />
    </div>
  );
}

function RoomHeader({
  channelName,
  phase,
  remoteCount,
  onLeave,
  debugOpen,
  onToggleDebug,
  ghostCount,
}: {
  channelName: string;
  phase: HangoutPhase;
  remoteCount: number;
  onLeave: () => void;
  debugOpen: boolean;
  onToggleDebug: () => void;
  ghostCount: number;
}) {
  return (
    <header className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)] bg-[var(--panel)]">
      <div className="min-w-0 flex-1">
        <h1 className="text-lg font-semibold truncate">{channelName}</h1>
        <p className="text-xs text-[var(--fg-muted)] mt-0.5">
          {remoteCount === 0
            ? 'Waiting for others to join…'
            : `${remoteCount} other${remoteCount === 1 ? '' : 's'} in this room`}
          {ghostCount > 0 && (
            <span className="ml-2 text-red-400">· {ghostCount} ghost{ghostCount === 1 ? '' : 's'}</span>
          )}
        </p>
      </div>
      <div className="flex items-center gap-3 shrink-0">
        <PhaseChip phase={phase} />
        <button
          type="button"
          onClick={onToggleDebug}
          title="Toggle debug panel (⌘⇧D)"
          aria-pressed={debugOpen}
          className={cn(
            'h-8 px-2.5 rounded text-xs border transition-colors',
            debugOpen
              ? 'border-[var(--accent)] text-[var(--accent)] bg-[var(--accent)]/10'
              : 'border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)]',
          )}
        >
          Debug
        </button>
        <Button variant="ghost" size="sm" onClick={onLeave}>Leave</Button>
      </div>
    </header>
  );
}

function PhaseChip({ phase }: { phase: HangoutPhase }) {
  const styles: Record<HangoutPhase, string> = {
    idle:         'bg-[var(--panel-2)] text-[var(--fg-muted)]',
    joining:      'bg-amber-500/15 text-amber-400',
    joined:       'bg-emerald-500/15 text-emerald-400',
    reconnecting: 'bg-amber-500/15 text-amber-400 animate-pulse',
    ended:        'bg-[var(--panel-2)] text-[var(--fg-muted)]',
    failed:       'bg-red-500/15 text-red-400',
  };
  const labels: Record<HangoutPhase, string> = {
    idle:         'Idle',
    joining:      'Joining…',
    joined:       'Live',
    reconnecting: 'Reconnecting…',
    ended:        'Ended',
    failed:       'Failed',
  };
  return (
    <span className={cn(
      'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium',
      styles[phase],
    )}>
      <span className={cn(
        'h-1.5 w-1.5 rounded-full',
        phase === 'joined' && 'bg-emerald-400',
        phase === 'joining' && 'bg-amber-400',
        phase === 'reconnecting' && 'bg-amber-400 animate-pulse',
        phase === 'failed' && 'bg-red-400',
        (phase === 'idle' || phase === 'ended') && 'bg-[var(--fg-muted)]',
      )} />
      {labels[phase]}
    </span>
  );
}

function PhaseBanner({
  phase,
  onLeave,
  onRetry,
  errorMsg,
}: {
  phase: HangoutPhase;
  onLeave: () => void;
  onRetry: () => void;
  errorMsg: string | null;
}) {
  if (phase === 'reconnecting') {
    return (
      <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10">
        <div className="flex items-center gap-3 rounded-full bg-amber-500/15 backdrop-blur-md px-4 py-2 border border-amber-500/30">
          <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
          <span className="text-sm text-amber-200">Reconnecting…</span>
        </div>
      </div>
    );
  }

  if (phase === 'failed') {
    return (
      <div className="absolute inset-0 grid place-items-center bg-black/60 backdrop-blur-sm">
        <div className="flex flex-col items-center gap-3 p-6 rounded-xl bg-[var(--panel)] border border-[var(--border)] max-w-md">
          <div className="text-lg font-semibold text-red-400">Call failed</div>
          {errorMsg && <p className="text-sm text-[var(--fg-muted)] text-center">{errorMsg}</p>}
          <div className="flex gap-2 mt-2">
            <Button variant="ghost" size="sm" onClick={onLeave}>Leave</Button>
            <Button variant="primary" size="sm" onClick={onRetry}>Try again</Button>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'ended') {
    return (
      <div className="absolute inset-0 grid place-items-center bg-black/60 backdrop-blur-sm">
        <div className="flex flex-col items-center gap-3 p-6 rounded-xl bg-[var(--panel)] border border-[var(--border)]">
          <div className="text-lg font-semibold">You left the call</div>
          <Button variant="primary" size="sm" onClick={onRetry}>Rejoin</Button>
        </div>
      </div>
    );
  }

  return null;
}

function ControlsBar({
  isMuted,
  isCameraOn,
  onToggleMute,
  onToggleCamera,
  onLeave,
  disabled,
}: {
  isMuted: boolean;
  isCameraOn: boolean;
  onToggleMute: () => void;
  onToggleCamera: () => void;
  onLeave: () => void;
  disabled: boolean;
}) {
  return (
    <footer className="flex items-center justify-center gap-3 px-6 py-4 border-t border-[var(--border)] bg-[var(--panel)]">
      <ControlButton
        active={!isMuted}
        onClick={onToggleMute}
        disabled={disabled}
        label={isMuted ? 'Unmute mic' : 'Mute mic'}
        icon={isMuted ? <MicOffIcon /> : <MicOnIcon />}
      />
      <ControlButton
        active={isCameraOn}
        onClick={onToggleCamera}
        disabled={disabled}
        label={isCameraOn ? 'Turn camera off' : 'Turn camera on'}
        icon={isCameraOn ? <CamOnIcon /> : <CamOffIcon />}
      />
      <button
        type="button"
        onClick={onLeave}
        className="inline-flex items-center justify-center h-11 px-5 rounded-full bg-red-500 hover:bg-red-600 text-white text-sm font-medium transition-colors"
      >
        Leave
      </button>
    </footer>
  );
}

function ControlButton({
  active,
  onClick,
  disabled,
  label,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  disabled: boolean;
  label: string;
  icon: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex items-center justify-center h-11 w-11 rounded-full transition-colors',
        'border border-[var(--border)]',
        active
          ? 'bg-[var(--panel-2)] hover:bg-[var(--panel-3)] text-[var(--fg)]'
          : 'bg-red-500/15 hover:bg-red-500/25 text-red-400',
        disabled && 'opacity-40 cursor-not-allowed',
      )}
    >
      {icon}
    </button>
  );
}

function MicOnIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}
function MicOffIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="2" y1="2" x2="22" y2="22" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
      <path d="M15 9.34V5a3 3 0 0 0-5.94-.6" />
      <path d="M17 16.95A7 7 0 0 1 5 12v-2" />
      <path d="M19 10v2a7 7 0 0 1-.11 1.23" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}
function CamOnIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m22 8-6 4 6 4V8Z" />
      <rect x="2" y="6" width="14" height="12" rx="2" ry="2" />
    </svg>
  );
}
function CamOffIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="2" y1="2" x2="22" y2="22" />
      <path d="M10.5 6.5h3.5a2 2 0 0 1 2 2v2.5" />
      <path d="M2 6.5v9a2 2 0 0 0 2 2h7" />
      <path d="m22 8-6 4 6 4V8Z" />
    </svg>
  );
}

