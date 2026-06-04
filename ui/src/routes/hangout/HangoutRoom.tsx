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
import { useStudioPublisher, type PublisherState } from '../../hooks/useStudioPublisher';
import { useChannelParticipants } from '../../hooks/useChannelParticipants';
import { RemoteVideo, RemoteConnectingTile } from './RemoteVideo';
import { HangoutPreJoin } from './HangoutPreJoin';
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
  const [recordingEnabled, setRecordingEnabled] = useState<boolean>(false);

  useEffect(() => {
    if (!arn) return;
    let cancelled = false;
    api.listChannels()
      .then(list => {
        if (cancelled) return;
        const ch = list.find(c => c.arn === arn);
        setChannelName(ch?.name || arn.split('/').pop() || arn);
        setRecordingEnabled(!!ch?.recordingConfiguration?.enabled);
      })
      .catch(() => { /* no-op — header just falls back to arn */ });
    return () => { cancelled = true; };
  }, [arn]);

  // v3.1 — three-stage flow: pre-join → joining → live. `preJoinDone`
  // gates the publishing useStudioPublisher captureAndStart call so
  // the green room can show the camera preview without immediately
  // publishing. The bare "Join hangout" button overlay is gone — the
  // pre-join screen is the canonical join surface.
  const [preJoinDone, setPreJoinDone] = useState(false);
  const [joinIntent, setJoinIntent] = useState<{ audio: boolean; video: boolean } | null>(null);

  const { state, captureAndStart, stop, togglePause, setAudio } = useStudioPublisher({
    selectedArn: arn,
    recEnabled: recordingEnabled,
    videoRef: localVideoRef,
    localParticipantId,
  });

  const handlePreJoinAccept = useCallback((intent: { audio: boolean; video: boolean }) => {
    setJoinIntent(intent);
    setPreJoinDone(true);
    // Honor the user's pre-flight mic intent. Camera-off pre-flight is
    // a v4 follow-up — useStudioPublisher always captures both kinds
    // for now; the user can hit the mute/camera button after join.
    if (!intent.audio) setAudio(false);
    void captureAndStart();
  }, [captureAndStart, setAudio]);

  const handlePreJoinCancel = useCallback(() => navigate('/hangout'), [navigate]);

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

  // Subscribe to remotes as soon as we land on the route — not after the
  // user clicks Join. This way the second tab sees the first tab's video
  // immediately (preview mode) and clicking Join just adds our own publish
  // on top. Filtering by localParticipantId still excludes our own producer
  // from the remote roster once we DO publish.
  const remoteParticipants = useChannelParticipants(arn, localParticipantId);

  // Skip participants still in `connecting` state — they don't have a
  // MediaStream yet so useActiveSpeaker can't sample audio levels from
  // them. They re-enter the speakers array as soon as WHEP completes.
  const speakerSources = useMemo(
    () => remoteParticipants
      .filter((p): p is typeof p & { stream: MediaStream } => p.stream !== null)
      .map(p => ({ id: p.id, stream: p.stream })),
    [remoteParticipants],
  );
  const activeSpeakerId = useActiveSpeaker(speakerSources);

  const phase = useHangoutPhase(state);

  // Room duration timer — starts the first time we reach 'joined' and
  // keeps ticking even through reconnects. Reset only if the user leaves
  // and re-enters via the lobby (new mount). `tickCount` is the per-second
  // re-render driver — useMemo MUST list it as a dep or the elapsedLabel
  // pins to "0:00" forever (Date.now() inside the memo is evaluated only
  // when deps change, and joinedAt is stable for the whole session).
  const [joinedAt, setJoinedAt] = useState<number | null>(null);
  useEffect(() => {
    if (phase === 'joined' && joinedAt === null) setJoinedAt(Date.now());
  }, [phase, joinedAt]);
  const [tickCount, setTickCount] = useState(0);
  useEffect(() => {
    if (joinedAt === null) return;
    const id = window.setInterval(() => setTickCount(t => (t + 1) % 1_000_000), 1000);
    return () => window.clearInterval(id);
  }, [joinedAt]);
  const elapsedLabel = useMemo(() => {
    if (joinedAt === null) return null;
    const sec = Math.floor((Date.now() - joinedAt) / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }, [joinedAt, tickCount]);

  // Auto-reconnect on ICE/PC failure. useStudioPublisher doesn't retry
  // internally (it's shared with the Studio route where a deliberate stop
  // is expected to end the broadcast), so HangoutRoom drives the retry
  // loop. Triggers when phase enters 'reconnecting' or 'failed' AND we'd
  // been live before — equivalent to the manual page reload that works
  // today. Exponential backoff (2s, 4s, 8s, 16s, cap), then give up so we
  // don't churn the SFU forever after a permanent network loss.
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!arn) return;
    const clear = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
    if (phase === 'joined' || phase === 'idle') {
      reconnectAttemptsRef.current = 0;
      clear();
      return;
    }
    if (phase !== 'reconnecting' && phase !== 'failed') return;
    if (reconnectTimerRef.current !== null) return;
    if (reconnectAttemptsRef.current >= 4) return;  // 2+4+8+16 = 30s before we stop trying

    const delayMs = Math.min(2000 * (1 << reconnectAttemptsRef.current), 16000);
    reconnectAttemptsRef.current += 1;
    reconnectTimerRef.current = window.setTimeout(async () => {
      reconnectTimerRef.current = null;
      try { await stop({ silent: true }); } catch { /* ignore */ }
      try { await captureAndStart(); } catch { /* useStudioPublisher surfaces its own error toast */ }
    }, delayMs);

    return clear;
  }, [arn, phase, captureAndStart, stop]);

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

  // v3.1 — render a "Connecting Bob…" tile for participants whose
  // WHEP handshake is still in flight, instead of a black square. The
  // tile transitions to a live <RemoteVideo> as soon as the stream
  // attaches. Same logic for reconnecting/failed states.
  const remoteTiles = useMemo<HangoutLayoutParticipant[]>(() => remoteParticipants.map(rp => {
    const displayName = rp.id.slice(0, 6);
    if (!rp.stream || rp.state === 'connecting') {
      return {
        id: rp.id,
        displayName,
        isMuted: true,
        videoElement: <RemoteConnectingTile displayName={displayName} state="connecting" />,
      };
    }
    if (rp.state === 'reconnecting' || rp.state === 'failed') {
      return {
        id: rp.id,
        displayName,
        isMuted: true,
        videoElement: <RemoteConnectingTile displayName={displayName} state={rp.state} />,
      };
    }
    return {
      id: rp.id,
      displayName,
      isMuted: !rp.hasAudio,
      videoElement: <RemoteVideo stream={rp.stream} />,
    };
  }), [remoteParticipants]);

  // Equal-tile grid: include local as a peer in the participants array
  // (instead of HangoutLayout's localParticipant prop which demotes the
  // local user to a small PiP overlay at N≤2). For a hangout this is the
  // expected layout — you're a tile like anyone else, not a corner card.
  //
  // The local tile is ALWAYS in the grid — its <video ref={localVideoRef}>
  // must be mounted in the DOM when captureAndStart() runs so the ref is
  // attached and srcObject can be set. Gating render on state.publishing
  // would race: by the time React mounts the element the publisher has
  // already tried (and failed) to bind the stream, leaving the tile black.
  // Before publishing, the tile shows a black video + "You" label —
  // intentional Zoom-style "join preview" idle state.
  const allTiles = useMemo<HangoutLayoutParticipant[]>(
    () => [localTile, ...remoteTiles],
    [localTile, remoteTiles],
  );

  const leave = useCallback(async () => {
    // {silent: true} bypasses useStudioPublisher's broadcaster-style
    // "Stop streaming? This ends the live publish for all viewers." confirm.
    // In a hangout, Leave is per-participant — closing this tab's transport
    // doesn't end anyone else's session.
    await stop({ silent: true });
    navigate('/hangout');
  }, [stop, navigate]);

  const handleToggleMute = useCallback(() => {
    setAudio(!state.audio);
    notify(state.audio ? 'Microphone muted' : 'Microphone unmuted', 'info');
  }, [setAudio, state.audio, notify]);

  const handleToggleCamera = useCallback(() => {
    togglePause();
  }, [togglePause]);

  // v3.1 — gate: until the user clicks Join in the green room, render
  // the pre-join. Keeps useStudioPublisher's captureAndStart out of
  // the way so we don't burn a publisher slot just for the preview.
  // Pre-join's own usePreJoinCamera holds the preview stream; on Join
  // it tears down and HangoutRoom's captureAndStart re-acquires.
  if (!preJoinDone) {
    return (
      <HangoutPreJoin
        arn={arn}
        channelName={channelName || arn}
        onJoin={handlePreJoinAccept}
        onCancel={handlePreJoinCancel}
      />
    );
  }
  void joinIntent; // referenced in handlePreJoinAccept; tsc happy

  return (
    <div className="flex flex-col h-full min-h-0 bg-[var(--bg)] text-[var(--fg)]">
      <RoomHeader
        channelName={channelName || arn}
        phase={phase}
        remoteCount={remoteParticipants.length}
        isLocalPublishing={state.publishing}
        recordingEnabled={recordingEnabled}
        recordingActive={recordingEnabled && state.publishing}
        elapsedLabel={elapsedLabel}
        onLeave={() => void leave()}
        debugOpen={debugOpen}
        onToggleDebug={() => setDebugOpen(v => !v)}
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

        {/* v3.1 — full-screen Joining… overlay between click-Join and
            phase=='joined'. Replaces the bare PhaseChip in the header
            as the user's primary feedback during the WHIP handshake.
            Includes a 10s timeout so the user is never trapped on a
            stuck "Joining…" — after that we surface a "taking longer
            than usual" panel with Retry/Leave actions. The publisher
            may STILL be retrying internally; clicking Retry forces a
            fresh captureAndStart with a clean teardown. */}
        {phase === 'joining' && (
          <JoiningOverlay
            channelName={channelName || 'the room'}
            iceState={state.iceState}
            onRetry={() => { void (async () => {
              try { await stop({ silent: true }); } catch { /* */ }
              try { await captureAndStart(); } catch { /* */ }
            })(); }}
            onLeave={() => void leave()}
          />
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
  isLocalPublishing,
  recordingEnabled,
  recordingActive,
  elapsedLabel,
  onLeave,
  debugOpen,
  onToggleDebug,
}: {
  channelName: string;
  phase: HangoutPhase;
  remoteCount: number;
  isLocalPublishing: boolean;
  recordingEnabled: boolean;
  recordingActive: boolean;
  elapsedLabel: string | null;
  onLeave: () => void;
  debugOpen: boolean;
  onToggleDebug: () => void;
}) {
  // People in the room = remote subscribers + 1 (us) if we're publishing.
  // Before we publish we're an observer — say so explicitly when there's
  // someone already in the call so it's obvious we just need to click Join.
  const peopleCount = remoteCount + (isLocalPublishing ? 1 : 0);
  let peopleLabel: string;
  if (isLocalPublishing) {
    peopleLabel = peopleCount === 1
      ? '1 person in the room (just you)'
      : `${peopleCount} people in the room`;
  } else if (remoteCount > 0) {
    peopleLabel = remoteCount === 1
      ? '1 person is already here — click Join to participate'
      : `${remoteCount} people are already here — click Join to participate`;
  } else {
    peopleLabel = 'Waiting for others to join…';
  }

  return (
    <header className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)] bg-[var(--panel)]">
      <div className="min-w-0 flex-1">
        <h1 className="text-lg font-semibold truncate">{channelName}</h1>
        <p className="text-xs text-[var(--fg-muted)] mt-0.5 flex items-center gap-2 flex-wrap">
          <span>{peopleLabel}</span>
          {recordingEnabled && (
            <RecordingPill active={recordingActive} />
          )}
          {elapsedLabel && (
            <span
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums bg-[var(--panel-2)] text-[var(--fg-muted)] border border-[var(--border)]"
              title="Time since you joined this room"
            >
              <ClockIcon />
              {elapsedLabel}
            </span>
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

function RecordingPill({ active }: { active: boolean }) {
  return (
    <span
      title={active
        ? 'Recording — saved to /recordings when the call ends'
        : 'Recording armed — will start when someone joins'}
      className={cn(
        'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide',
        active
          ? 'bg-red-500/15 text-red-300'
          : 'bg-[var(--panel-2)] text-[var(--fg-muted)]',
      )}
    >
      <span className={cn(
        'h-1.5 w-1.5 rounded-full',
        active ? 'bg-red-400 animate-pulse' : 'bg-[var(--fg-muted)]',
      )} />
      Rec
    </span>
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

function ClockIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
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

/**
 * v3.1 — joining overlay with a 10s patience window. First phase:
 * normal spinner + "Joining…". After SLOW_THRESHOLD_MS the copy
 * shifts to a more diagnostic explanation, biased toward the most
 * common failure mode (mediasoup DTLS stalling on the kubectl-port-
 * forward TCP fallback). Always offers Retry / Leave so the user
 * is never trapped on a hung WHIP. The publisher's iceState gives
 * us a hint: 'checking' = stuck waiting for first STUN response
 * (network/firewall); 'connected' but no `phase=joined` = WHIP/
 * DTLS path stuck; 'failed' = hard ICE failure.
 */
function JoiningOverlay({
  channelName,
  iceState,
  onRetry,
  onLeave,
}: {
  channelName: string;
  iceState: PublisherState['iceState'];
  onRetry: () => void;
  onLeave: () => void;
}) {
  const [slow, setSlow] = useState(false);
  const SLOW_THRESHOLD_MS = 10000;
  useEffect(() => {
    const t = window.setTimeout(() => setSlow(true), SLOW_THRESHOLD_MS);
    return () => window.clearTimeout(t);
  }, []);

  const diagnostic = useMemo(() => {
    if (!slow) {
      return { title: `Joining ${channelName}…`, body: 'Connecting your camera and microphone to the SFU.' };
    }
    if (iceState === 'failed') {
      return {
        title: "Couldn't reach the SFU",
        body: "ICE failed — your browser couldn't open a media connection. This is usually a firewall, VPN, or browser-extension blocking WebRTC. Retry, or leave and try a different network.",
      };
    }
    if (iceState === 'checking' || iceState === 'new') {
      return {
        title: 'Stuck on connectivity check',
        body: "Your browser sent ICE candidates but the SFU isn't responding. In local dev this is almost always a kubectl-port-forward limitation — UDP isn't proxied and TCP fallback can stall. Retry, or switch the SFU to hostNetwork in k8s/overlays/local.",
      };
    }
    if (iceState === 'disconnected') {
      return {
        title: 'Connection dropped',
        body: 'ICE went disconnected. Network blip or backgrounded tab. Retry sends a fresh WHIP.',
      };
    }
    return {
      title: 'Taking longer than usual…',
      body: 'The SFU accepted your WHIP but DTLS isn\'t completing. Most common cause in local dev: ICE-TCP through kubectl port-forward stalls with 2+ concurrent publishers. Retry, or leave and rejoin from the lobby.',
    };
  }, [slow, iceState, channelName]);

  return (
    <div className="absolute inset-0 grid place-items-center bg-black/55 backdrop-blur-sm z-20">
      <div className="flex flex-col items-center gap-4 p-6 rounded-2xl bg-[var(--panel)] border border-[var(--border)] max-w-md">
        <svg width="36" height="36" viewBox="0 0 24 24" className="animate-spin text-[var(--accent)]" aria-hidden>
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" strokeOpacity="0.25" />
          <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <div className="text-base font-semibold text-center">{diagnostic.title}</div>
        <p className="text-xs text-[var(--fg-muted)] text-center">{diagnostic.body}</p>
        {slow && iceState && (
          <p className="text-[10px] text-[var(--fg-muted)] font-mono">iceState: {iceState}</p>
        )}
        {slow && (
          <div className="mt-2 flex gap-2">
            <Button variant="ghost" size="sm" onClick={onLeave}>Leave</Button>
            <Button variant="primary" size="sm" onClick={onRetry}>Retry</Button>
          </div>
        )}
      </div>
    </div>
  );
}

