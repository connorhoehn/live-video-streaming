// HangoutRoom — Google-Meet-style hangout for an LVS channel.
//
// Composes the ui-components hangout primitives end-to-end:
//   HangoutPreJoinShell  — green room (camera preview, mic/cam toggles, roster)
//   useLVSHangout        — WHIP publisher + parallel WHEP fan-out + screen-share
//   HangoutLayout        — tile grid with screen-share spotlight promotion
//   HangoutRoomHeader    — top bar (channel name, phase, recording, elapsed)
//   MediaControlsBar     — bottom bar (mic, cam, screen-share, leave)
//
// We render HangoutLayout directly (rather than WrappedLVSHangoutLayout)
// and project useLVSHangout's participant list into HangoutLayoutParticipant
// shape ourselves. WrappedLVSHangoutLayout opens its own useLVSHangout
// instance internally — composing it alongside the controls' useLVSHangout
// would create a second WS subscription + second WHIP publisher under
// the same participantId. Inline projection keeps one publisher and one
// fan-out.
//
// Auth: dev-mode mints a participant token via `/api/sessions/:arn/join`
// (LVS_AUTH_BYPASS=true skips cognito). The token decodes to (arn,
// participantId) which useLVSHangout consumes directly.

import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  AutoplayGate,
  CallNoticePill,
  HangoutLayout,
  HangoutPreJoinShell,
  HangoutRoomHeader,
  MediaControlsBar,
  ReconnectingBanner,
  RemoteTileSlot,
  StreamVideo,
  formatCallElapsed,
  type HangoutLayoutParticipant,
  type HangoutPhase as ComposeHangoutPhase,
  type PreJoinReadyState,
  type PreJoinRosterEntry,
} from '@connorhoehn/ui-components/video';
import { PageFrame, Stack, type BreadcrumbItem } from '@connorhoehn/ui-components/shared';
import {
  useLVSHangout,
  type HangoutConnectionState,
  type HangoutParticipant,
} from '@connorhoehn/realtime-modules/client/video';

import { api } from '../../lib/api';
import { useUI } from '../../components/UIProvider';
import { usePreJoinCamera } from '../../hooks/usePreJoinCamera';
import { useRouteBreadcrumbs } from '../../hooks/useRouteBreadcrumbs';

interface SessionTicket {
  stageToken: string;
  participantId: string;
}

function mapPhase(state: HangoutConnectionState): ComposeHangoutPhase {
  switch (state) {
    case 'idle': return 'idle';
    case 'connecting': return 'joining';
    case 'connected': return 'joined';
    case 'reconnecting': return 'reconnecting';
    case 'failed': return 'failed';
    default: return 'idle';
  }
}

function projectToLayoutShape(p: HangoutParticipant): HangoutLayoutParticipant {
  const isLocal = p.isLocal;
  const displayName = isLocal
    ? (p.displayName || 'You')
    : (p.displayName || p.participantId.slice(0, 8));
  const stream = p.streams[0];
  const screen = p.screenStream;
  let videoElement: ReactNode;
  if (stream) {
    // Local tile is muted (we don't want to hear our own mic playback),
    // so autoplay is never blocked → bare <StreamVideo>. Remote tiles
    // are unmuted (audio routed through the same element) and Chrome /
    // Safari refuse autoplay without engagement → wrap in
    // <AutoplayGate> so a "Tap to unmute" chip surfaces when blocked
    // and one click resumes every paused <video> on the page.
    videoElement = isLocal ? (
      <StreamVideo
        stream={stream}
        muted
        className="w-full h-full object-cover -scale-x-100"
      />
    ) : (
      <AutoplayGate
        stream={stream}
        className="w-full h-full object-cover"
      />
    );
  } else {
    videoElement = (
      <RemoteTileSlot stream={undefined} displayName={displayName} cameraOn={false} avatarSize={64} />
    );
  }
  // Screen-share spotlight — same autoplay split: local muted, remote
  // wraps in <AutoplayGate> for the same Chrome/Safari rejection class.
  const screenElement: ReactNode | undefined = screen ? (
    isLocal ? (
      <StreamVideo
        stream={screen}
        muted
        className="w-full h-full object-contain"
      />
    ) : (
      <AutoplayGate
        stream={screen}
        className="w-full h-full object-contain"
      />
    )
  ) : undefined;
  return {
    id: p.participantId,
    displayName,
    isLocal,
    isMuted: !p.hasAudio,
    videoElement,
    screenElement,
  };
}

export function HangoutRoom() {
  const { arn = '' } = useParams<{ arn: string }>();
  const navigate = useNavigate();
  const { notify } = useUI();

  // ── Channel metadata (cosmetic + recording flag) ──────────────────────
  const [channelName, setChannelName] = useState<string>('');
  const [recordingEnabled, setRecordingEnabled] = useState<boolean>(false);
  useEffect(() => {
    if (!arn) return;
    let cancelled = false;
    api.listChannels()
      .then((list) => {
        if (cancelled) return;
        const ch = list.find((c) => c.arn === arn);
        setChannelName(ch?.name || arn.split('/').pop() || arn);
        setRecordingEnabled(!!ch?.recordingConfiguration?.enabled);
      })
      .catch(() => { /* header falls back to the arn slug */ });
    return () => { cancelled = true; };
  }, [arn]);

  // ── Pre-join camera preview (independent of the publisher PC) ─────────
  // Acquired the moment the route mounts so the user can see themselves
  // before clicking Join. Stays mounted across Join — useLVSHangout
  // opens its own getUserMedia for publishing; the pre-join stream is
  // torn down once the green room unmounts.
  const cam = usePreJoinCamera(true);

  // ── Pre-join readiness roster ─────────────────────────────────────────
  const [readyState, setReadyState] = useState<PreJoinReadyState>('empty');
  const [readyParticipants, setReadyParticipants] = useState<PreJoinRosterEntry[]>([]);
  const [readyLoading, setReadyLoading] = useState<boolean>(true);
  useEffect(() => {
    if (!arn) return;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const snap = await api.channelReady(arn);
        if (cancelled) return;
        const next: PreJoinRosterEntry[] = (snap.participants || []).map((p) => ({
          participantId: p.participantId,
          ready: !!p.ready,
          kinds: p.kinds,
        }));
        setReadyParticipants(next);
        const total = next.length;
        const liveCount = next.filter((p) => p.ready).length;
        if (total === 0) setReadyState('empty');
        else if (liveCount < total) setReadyState('pending');
        else setReadyState('ready');
      } catch { /* transient; keep last state */ }
      finally { if (!cancelled) setReadyLoading(false); }
    };
    void poll();
    timer = window.setInterval(poll, 3000);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [arn]);

  // ── Join: mint the participant token, transition to the call view ────
  const [ticket, setTicket] = useState<SessionTicket | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const handleJoin = useCallback(async (intent: { audio: boolean; video: boolean }) => {
    if (!arn || ticket) return;
    setJoinError(null);
    const userId = `user-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const r = await api.joinHangout(arn, { userId, displayName: userId, role: 'publisher' });
      setTicket({ stageToken: r.token, participantId: r.participantId });
      setPendingIntent(intent);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setJoinError(`Couldn't join: ${msg}`);
      notify(`Couldn't join: ${msg}`, 'error');
    }
  }, [arn, ticket, notify]);

  const handleCancel = useCallback(() => navigate('/hangout'), [navigate]);

  // The trail ends at the room itself; the room's name is the page title,
  // folded into the trail so the call keeps the whole column.
  const crumbs = useRouteBreadcrumbs();
  const trail: BreadcrumbItem[] | undefined = crumbs?.slice(0, -1);
  const title = channelName || arn;

  // ── In-call view: useLVSHangout + composite chrome ───────────────────
  if (!ticket) {
    return (
      <PageFrame title={title} breadcrumbs={trail} collapsed body="scroll">
      <HangoutPreJoinShell
        channelName={channelName || arn}
        previewStream={cam.stream}
        permission={cam.permission}
        permissionMessage={cam.errorMessage}
        audioEnabled={cam.audioEnabled}
        videoEnabled={cam.videoEnabled}
        onToggleAudio={cam.toggleAudio}
        onToggleVideo={cam.toggleVideo}
        onRetryPermission={cam.retry}
        participants={readyParticipants}
        readyState={readyState}
        readyLoading={readyLoading}
        onJoin={handleJoin}
        onCancel={handleCancel}
        subtitleOverride={joinError ?? undefined}
      />
      </PageFrame>
    );
  }

  return (
    <PageFrame title={title} breadcrumbs={trail} collapsed body="fill">
    <InCall
      arn={arn}
      ticket={ticket}
      channelName={title}
      recordingEnabled={recordingEnabled}
      initialIntent={pendingIntent}
      onLeave={() => {
        setTicket(null);
        setPendingIntent(null);
        navigate('/hangout');
      }}
    />
    </PageFrame>
  );
}

// pendingIntent lives outside the conditional so the InCall mount picks
// it up — closure over a useState value inside a branch doesn't work.
// Hoisted to a module-level WeakMap-ish ref-via-window would be wrong;
// instead, the parent owns it via a sibling state slot.
let pendingIntent: { audio: boolean; video: boolean } | null = null;
function setPendingIntent(v: { audio: boolean; video: boolean } | null) { pendingIntent = v; }

function InCall({
  arn,
  ticket,
  channelName,
  recordingEnabled,
  initialIntent,
  onLeave,
}: {
  arn: string;
  ticket: SessionTicket;
  channelName: string;
  recordingEnabled: boolean;
  initialIntent: { audio: boolean; video: boolean } | null;
  onLeave: () => void;
}) {
  const hangout = useLVSHangout({
    stageToken: ticket.stageToken,
    participantId: ticket.participantId,
    userId: ticket.participantId.slice(0, 8),
    // useLVSHangout's internal useLVSPublisher requires either an
    // <LVSProvider> ancestor OR per-hook (baseUrl + getAuthToken)
    // overrides. We're not wrapping the route in a provider, so pass
    // baseUrl explicitly. Same-origin means the Vite dev proxy at
    // /api/* forwards to the SFU on localhost:3901 transparently.
    baseUrl: window.location.origin,
    getAuthToken: async () => {
      // Stage tokens have a TTL (default 1h). When the SDK needs a fresh
      // one mid-call (refresh path), mint a new one with the same
      // arn+userId pair. participantId stays stable so subscribers don't
      // see a phantom rejoin.
      const userId = ticket.participantId.split('-')[0] ?? ticket.participantId;
      const r = await api.joinHangout(arn, { userId, role: 'publisher' });
      return r.token;
    },
  });

  // Apply the pre-join intent once on first connect.
  const [intentApplied, setIntentApplied] = useState(false);
  useEffect(() => {
    if (intentApplied) return;
    if (!hangout.isJoined) return;
    if (initialIntent && initialIntent.audio === false) hangout.toggleMute(true);
    if (initialIntent && initialIntent.video === false) hangout.toggleCamera(true);
    setIntentApplied(true);
  }, [hangout, initialIntent, intentApplied]);

  // Local audio-on tracking — the hook doesn't expose it; toggleMute()
  // is the only mic surface. Camera state IS exposed via isCameraEnabled.
  const [audioOn, setAudioOn] = useState<boolean>(initialIntent?.audio ?? true);
  const handleToggleAudio = useCallback(() => {
    const next = !audioOn;
    hangout.toggleMute(!next);
    setAudioOn(next);
  }, [audioOn, hangout]);
  const handleToggleVideo = useCallback(() => {
    hangout.toggleCamera(hangout.isCameraEnabled);
  }, [hangout]);
  const handleToggleScreenShare = useCallback(() => {
    if (hangout.isScreenSharing) hangout.stopScreenShare();
    else void hangout.startScreenShare();
  }, [hangout]);
  const handleLeave = useCallback(() => {
    hangout.leave();
    onLeave();
  }, [hangout, onLeave]);

  // Elapsed-time chip on the header. Starts ticking on first 'connected'
  // and survives reconnects.
  const [joinedAt, setJoinedAt] = useState<number | null>(null);
  const [, forceTick] = useState(0);
  useEffect(() => {
    if (hangout.connectionState === 'connected' && joinedAt === null) {
      setJoinedAt(Date.now());
    }
  }, [hangout.connectionState, joinedAt]);
  useEffect(() => {
    if (joinedAt === null) return;
    const id = window.setInterval(() => forceTick((n) => (n + 1) % 1_000_000), 1000);
    return () => window.clearInterval(id);
  }, [joinedAt]);
  const elapsedLabel = joinedAt !== null ? formatCallElapsed(Math.max(0, Date.now() - joinedAt)) : undefined;

  const tiles = useMemo<HangoutLayoutParticipant[]>(
    () => hangout.participants.map(projectToLayoutShape),
    [hangout.participants],
  );

  const remoteCount = useMemo(
    () => hangout.participants.filter((p) => !p.isLocal).length,
    [hangout.participants],
  );

  return (
    <Stack gap="none" className="h-full min-h-0">
      <HangoutRoomHeader
        channelName={channelName}
        subtitle={remoteCount === 0
          ? 'Waiting for others to join…'
          : remoteCount === 1
            ? '1 other in the call'
            : `${remoteCount} others in the call`}
        recording={recordingEnabled
          ? { armed: true, active: hangout.isJoined }
          : undefined}
        elapsedLabel={elapsedLabel}
        phase={mapPhase(hangout.connectionState)}
      />

      {/* The stage: positioned so the call notices float over the tiles. */}
      <Stack gap="none" className="relative flex-1 min-h-0">
        <HangoutLayout
          participants={tiles}
          localParticipant={null}
          fillParent
          className="h-full"
        />
        <CallNoticePill show={!!hangout.error} tone="error" message={hangout.error} />
        <ReconnectingBanner show={!hangout.error && hangout.connectionState === 'reconnecting'} />
        <CallNoticePill
          show={!hangout.error && hangout.connectionState === 'failed'}
          tone="error"
          message="Connection failed — leave and rejoin from the lobby."
        />
      </Stack>

      <MediaControlsBar
        audioOn={audioOn}
        videoOn={hangout.isCameraEnabled}
        screenSharing={hangout.isScreenSharing}
        onToggleAudio={handleToggleAudio}
        onToggleVideo={handleToggleVideo}
        onToggleScreenShare={handleToggleScreenShare}
        onLeave={handleLeave}
      />
    </Stack>
  );
}
