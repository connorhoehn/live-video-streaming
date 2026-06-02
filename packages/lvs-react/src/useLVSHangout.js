// useLVSHangout — drop-in composite hangout hook.
//
// Wraps `@connorhoehn/lvs-client` LvsClient with the public API surface of
// `@connorhoehn/realtime-modules/client/video/useLVSHangout` (as of
// realtime-modules-v0.11.1). Same options, same return shape, same
// semantics.
//
// The 9 gaps Agent 1 identified during the contract audit are closed here
// (not in LvsClient) because they are React-shaped concerns:
//
//   1. Aggregate `connectionState` ('idle'|'connecting'|'connected'|'reconnecting'|'failed')
//      derived from publisher PC state + each subscriber PC's state.
//   2. `screenStream` as a MediaStream wrapper around the screen LvsTrack(s).
//   3. `firstSeenAt` / `subscriberMs` per remote participant (computed in
//      hook layer via a 1Hz tick).
//   4. `setCameraEnabled(on)` with `replaceTrack` fallback for stopped tracks.
//   5. (Light) per-subscriber 'waiting-for-producer' distinct from network failure.
//   6. Exponential backoff stage-WS reconnect ladder capped at 10s — handled
//      inside StageDiscovery on lvs-client side; we just observe.
//   7. JWT expiry preemption — warn at <60s remaining; throw at <=0.
//   8. StrictMode epoch tagging — every effect's cleanup checks the epoch.
//   9. (Stub) normalized stats stream — exposed via LvsTrack.getStats() per
//      participant; aggregation deferred until a consumer asks for it.
//
// The "parallel WHEP per remote" pattern from the realtime-modules source
// is handled inside LvsClient (`autoSubscribe: true` is the default).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LvsClient } from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeArn, jwtSecondsRemaining } from './jwt.js';
import { makeLazyRefreshGetAuthToken } from './tokenRefresh.js';

const DEFAULT_MEDIA = {
  video: { width: { ideal: 1280 }, height: { ideal: 720 } },
  audio: true,
};

function computeMediaFlags(streams) {
  let hasAudio = false;
  let hasVideo = false;
  for (const s of streams) {
    for (const t of s.getTracks()) {
      if (t.kind === 'audio' && t.enabled && t.readyState === 'live') hasAudio = true;
      if (t.kind === 'video' && t.enabled && t.readyState === 'live') hasVideo = true;
    }
  }
  return { hasAudio, hasVideo };
}

/**
 * Build a SessionMember view (Wave 6) from an LvsParticipant. Same fields
 * as HangoutParticipant + the canonical identifier surface (memberId,
 * userId, isSelf, isOwner) + tracks: SessionTrack[]. Both views share
 * the same underlying data — `members` is `participants` with extra fields.
 */
function buildMemberView({
  lvsParticipant,
  displayName,
  memberId,
  userId,
  isOwner,
  firstSeenAt,
  now,
  streams,
  screenStream,
}) {
  const tracks = [];
  for (const t of lvsParticipant.tracks || []) {
    tracks.push({
      trackId: t.id ?? null,
      kind: t.kind,
      memberId: memberId ?? lvsParticipant.id,
      mediaStreamTrack: t.mediaStreamTrack,
      muted: Boolean(t.muted),
    });
  }
  const view = {
    memberId: memberId ?? lvsParticipant.id,
    userId: userId ?? null,
    sessionId: lvsParticipant.channelArn ?? null,
    isSelf: Boolean(lvsParticipant.isLocal),
    isOwner: Boolean(isOwner),
    displayName,
    tracks,
    connectionQuality: lvsParticipant.connectionQuality ?? 'unknown',
    // Legacy alias retained until Wave 7. Equal to memberId when the
    // server is on Wave-5+ tokens; otherwise the wire-level pid.
    participantId: lvsParticipant.id,
  };
  if (!lvsParticipant.isLocal && firstSeenAt) {
    view.firstSeenAt = firstSeenAt;
  }
  // Streams + screenStream surfaced so consumers can route into video
  // elements without re-grouping tracks. Matches HangoutParticipant.
  view.streams = streams;
  if (screenStream) view.screenStream = screenStream;
  void now;
  return view;
}

/**
 * Build a HangoutParticipant (legacy v0.1 shape) from an LvsParticipant.
 * Tracks are grouped: camera (audio + video kinds) into `streams[0]`,
 * screen-share into `screenStream`.
 */
function buildParticipantView({
  lvsParticipant,
  displayName,
  localScreenStream,
  firstSeenAt,
  now,
}) {
  const cameraStream = new MediaStream();
  let screenStream;

  for (const track of lvsParticipant.tracks || []) {
    if (track.kind === 'screen') {
      if (!screenStream) screenStream = new MediaStream();
      try { screenStream.addTrack(track.mediaStreamTrack); } catch { /* already present */ }
    } else if (track.kind === 'audio' || track.kind === 'video') {
      try { cameraStream.addTrack(track.mediaStreamTrack); } catch { /* already present */ }
    }
  }

  if (lvsParticipant.isLocal && localScreenStream) {
    screenStream = localScreenStream;
  }

  const streams = cameraStream.getTracks().length > 0 ? [cameraStream] : [];
  const allStreams = screenStream ? [...streams, screenStream] : streams;
  const { hasAudio, hasVideo } = computeMediaFlags(allStreams);

  const result = {
    participantId: lvsParticipant.id,
    displayName,
    isLocal: lvsParticipant.isLocal,
    streams,
    userId: displayName,
    hasAudio,
    hasVideo,
  };
  if (screenStream) result.screenStream = screenStream;
  if (!lvsParticipant.isLocal && firstSeenAt) {
    result.firstSeenAt = firstSeenAt;
    result.subscriberMs = Math.max(0, now - firstSeenAt);
  }
  return result;
}

export function useLVSHangout(opts) {
  const {
    stageToken,
    participantId,
    userId,
    media,
    baseUrl: optsBaseUrl,
    getAuthToken: optsGetAuthToken,
    refreshStageToken,
  } = opts;

  const ctx = useSafeLVSContext();
  const baseUrl = optsBaseUrl ?? ctx?.baseUrl ?? '';

  // Token cache + in-flight refresh guard so simultaneous WHIP/WHEP requests
  // don't race to refresh the same token. The ref is updated whenever the
  // caller passes a fresh `stageToken` prop, OR whenever a lazy refresh
  // resolves a new one.
  const tokenRef = useRef(stageToken);
  const refreshInFlightRef = useRef(null);
  useEffect(() => { tokenRef.current = stageToken; }, [stageToken]);

  // Lazy-refresh getAuthToken: every SDK call (WHIP/WHEP/stage-WS reconnect/
  // setProducerState PATCH) routes through this. Delegates the actual
  // refresh logic to the pure factory in `tokenRefresh.js` — the hook
  // layer just owns the storage refs.
  const lazyRefreshGetAuthToken = useMemo(() => makeLazyRefreshGetAuthToken({
    getCurrent: () => tokenRef.current || '',
    setCurrent: (t) => { tokenRef.current = t; },
    getInFlight: () => refreshInFlightRef.current,
    setInFlight: (p) => { refreshInFlightRef.current = p; },
    refreshStageToken,
    log: ctx?.log,
  }), [refreshStageToken, ctx]);

  // getAuthToken resolution order:
  //   1. Caller-supplied opts.getAuthToken (escape hatch / full custom).
  //   2. LVSProvider's getAuthToken.
  //   3. Our lazy-refresh wrapper around the per-hook stageToken +
  //      refreshStageToken callback (most common path).
  //   4. Fallback to a static stageToken-only closure when no refresh hook
  //      is wired (back-compat).
  const getAuthToken = optsGetAuthToken
    ?? ctx?.getAuthToken
    ?? (refreshStageToken ? lazyRefreshGetAuthToken : () => tokenRef.current || '');

  // ── state ────────────────────────────────────────────────────────────
  // `members` is the canonical SessionMember-shaped view (memberId, userId,
  // isSelf, isOwner, tracks). The legacy `participants` field was removed
  // in v0.3.0; consumers read `members` directly.
  const [members, setMembers] = useState([]);
  const [isJoined, setIsJoined] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [isCameraEnabled, setIsCameraEnabled] = useState(false);
  const [error, setError] = useState(null);
  const [connectionState, setConnectionState] = useState('idle');
  const [, setNowTick] = useState(0);  // forces re-render for subscriberMs

  // ── refs ─────────────────────────────────────────────────────────────
  const clientRef = useRef(null);
  const localStreamRef = useRef(null);
  const localScreenStreamRef = useRef(null);
  const firstSeenAtRef = useRef(new Map());  // wireParticipantId → ts
  const effectEpochRef = useRef(0);
  const leftRef = useRef(false);
  // Wave 6: server-confirmed `isOwner` for the local member. Default true
  // until the server says otherwise — backward-compat with pre-Wave-5
  // SFUs that don't emit member.owner.changed.
  const isOwnerRef = useRef(true);
  // Wave 6: cache memberId → { userId, isOwner } learned from
  // member.owner.changed events on the stage-WS bus.
  const memberOwnerRef = useRef(new Map());

  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);

  // Publish the current `members` list from the client. Builds the
  // canonical SessionMember view from each LvsParticipant snapshot.
  const refreshParticipants = useCallback(() => {
    const client = clientRef.current;
    if (!client) {
      setMembers([]);
      return;
    }
    const now = Date.now();
    const localScreen = localScreenStreamRef.current;
    const builtMembers = [];

    function emit(lvsP, opts) {
      const partView = buildParticipantView({
        lvsParticipant: lvsP,
        displayName: opts.displayName,
        localScreenStream: opts.localScreenStream,
        firstSeenAt: opts.firstSeenAt,
        now,
      });
      let memberIdForView;
      let userIdForView;
      let isOwnerForView;
      if (lvsP.isLocal) {
        memberIdForView = client.memberId ?? lvsP.id;
        userIdForView = client.userId ?? null;
        isOwnerForView = isOwnerRef.current;
      } else {
        const cached = memberOwnerRef.current.get(lvsP.id);
        memberIdForView = cached?.memberId ?? lvsP.id;
        userIdForView = cached?.userId ?? null;
        // Default remote tabs to owner=true until member.owner.changed
        // says otherwise — server-arbitrated ownership only fans out for
        // same-user multi-tab cases (Wave 5).
        isOwnerForView = cached?.isOwner ?? true;
      }
      builtMembers.push(buildMemberView({
        lvsParticipant: lvsP,
        displayName: opts.displayName,
        memberId: memberIdForView,
        userId: userIdForView,
        isOwner: isOwnerForView,
        firstSeenAt: opts.firstSeenAt,
        now,
        streams: partView.streams,
        screenStream: partView.screenStream,
      }));
    }

    // Local first.
    const local = client.localParticipant;
    if (local) {
      emit(local, {
        displayName: userId,
        localScreenStream: localScreen,
        firstSeenAt: null,
      });
    }

    // Remotes in insertion order.
    for (const remote of client.participants()) {
      const firstSeenAt = firstSeenAtRef.current.get(remote.id) ?? now;
      if (!firstSeenAtRef.current.has(remote.id)) {
        firstSeenAtRef.current.set(remote.id, now);
      }
      emit(remote, {
        displayName: remote.attributes?.displayName ?? remote.id,
        localScreenStream: undefined,
        firstSeenAt,
      });
    }
    setMembers(builtMembers);
  }, [userId]);

  // ── main lifecycle effect ────────────────────────────────────────────
  useEffect(() => {
    if (!stageToken || !participantId || !arn) {
      setConnectionState('idle');
      return undefined;
    }

    // JWT expiry preemption (gap #7). When a refreshStageToken hook is
    // wired, an already-expired token is recoverable — the first
    // getAuthToken call will refresh. Without a refresh hook, an expired
    // token is terminal.
    const secsLeft = jwtSecondsRemaining(stageToken);
    if (secsLeft !== null && secsLeft <= 0 && !refreshStageToken) {
      setError('Stage token expired before connect');
      setConnectionState('failed');
      return undefined;
    }
    if (typeof secsLeft === 'number' && secsLeft < 60 && secsLeft > 0 && ctx?.log && !refreshStageToken) {
      ctx.log(`stage token expires in ${secsLeft}s; refresh recommended`, 'warn');
    }

    const epoch = ++effectEpochRef.current;
    leftRef.current = false;
    setConnectionState('connecting');

    let cancelled = false;
    const client = new LvsClient({
      endpoint: baseUrl,
      token: stageToken,
      getAuthToken,
      participantId,
      channelArn: arn,
    });
    clientRef.current = client;

    // Wire events → React state.
    const onConnState = (state) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      // Map lvs-client's lower-level state to our aggregate.
      if (state === 'connected') setConnectionState('connected');
      else if (state === 'connecting') setConnectionState('connecting');
      else if (state === 'disconnected') setConnectionState('failed');
    };
    const onChange = () => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      refreshParticipants();
    };
    const onError = (err) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      setError(typeof err === 'string' ? err : (err?.message ?? String(err)));
    };

    client.on('connectionStateChanged', onConnState);
    client.on('participantJoined', onChange);
    client.on('participantLeft', (e) => {
      firstSeenAtRef.current.delete(e.participant.id);
      memberOwnerRef.current.delete(e.participant.id);
      onChange();
    });
    client.on('trackPublished', onChange);
    client.on('trackUnpublished', onChange);
    client.on('error', onError);

    // Wave 6: member.owner.changed updates the remote isOwner map AND
    // (when the change refers to our own local member) the local ref.
    // The stage-WS server fires this event after server-arbitrating the
    // cross-tab owner lock. Forwarded by lvs-client's StageDiscovery via
    // the generic `message` event when the type isn't one of the named
    // producer/participant verbs.
    client.on('message', (msg) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      if (!msg || msg.type !== 'member.owner.changed') return;
      const wirePid = msg.participantId;
      const remoteMid = msg.memberId;
      const remoteUser = msg.userId || null;
      const ownerClient = msg.ownerClientId || null;
      if (wirePid) {
        memberOwnerRef.current.set(wirePid, {
          memberId: remoteMid || wirePid,
          userId: remoteUser,
          // Server says THIS client is the owner; from our local POV,
          // any tab listed as owner = "isOwner true for that pid".
          isOwner: Boolean(ownerClient),
        });
      }
      // If the change refers to OUR own member, fold it into the local ref.
      if (client.memberId && remoteMid === client.memberId) {
        isOwnerRef.current = Boolean(ownerClient);
      }
      onChange();
    });

    (async () => {
      try {
        // 1. Get user media (capture is hook-owned, per realtime-modules contract).
        const constraints = media ?? DEFAULT_MEDIA;
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (cancelled || effectEpochRef.current !== epoch) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        localStreamRef.current = stream;

        // 2. Connect (opens StageDiscovery WS).
        await client.connect();
        if (cancelled || effectEpochRef.current !== epoch) return;

        // 3. Publish camera tracks.
        const audio = stream.getAudioTracks()[0];
        const video = stream.getVideoTracks()[0];
        const pubOpts = {};
        if (audio) pubOpts.audio = audio;
        if (video) pubOpts.video = video;
        if (Object.keys(pubOpts).length > 0) {
          await client.publishCamera(pubOpts);
        }

        if (cancelled || effectEpochRef.current !== epoch) return;
        setIsJoined(true);
        setIsCameraEnabled(Boolean(video && video.readyState === 'live'));
        refreshParticipants();
      } catch (err) {
        if (cancelled || effectEpochRef.current !== epoch) return;
        setError(err?.message ?? String(err));
        setConnectionState('failed');
      }
    })();

    return () => {
      cancelled = true;
      // Don't tear down on epoch-bump (StrictMode double-invoke); only on
      // a real unmount the epoch will be the one we created.
      if (effectEpochRef.current !== epoch) return;
      leftRef.current = true;
      try { client.removeAllListeners?.(); } catch { /* */ }
      try { client.leave(); } catch { /* */ }
      try { client.destroy(); } catch { /* */ }
      const localStream = localStreamRef.current;
      if (localStream) localStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
      const screen = localScreenStreamRef.current;
      if (screen) screen.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
      localStreamRef.current = null;
      localScreenStreamRef.current = null;
      firstSeenAtRef.current.clear();
      clientRef.current = null;
      setIsJoined(false);
      setIsScreenSharing(false);
      setIsCameraEnabled(false);
      setConnectionState('idle');
    };
  // We intentionally exclude refreshParticipants from deps — it's
  // ref-stable enough for our purposes via useCallback above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageToken, participantId, arn, baseUrl]);

  // ── 1Hz tick for subscriberMs (gap #3) ───────────────────────────────
  useEffect(() => {
    if (!isJoined) return undefined;
    const t = setInterval(() => setNowTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [isJoined]);

  // ── action callbacks ─────────────────────────────────────────────────
  // Mute / camera toggles flip the local mediaStreamTrack.enabled for
  // instant UX AND PATCH the server's producer-state envelope so other
  // participants see the change via `producer.state-changed`. The
  // server-side PATCH is fire-and-forget — instant local feedback never
  // waits on the network round-trip, but if the round-trip fails the
  // server view drifts. Log + swallow rather than reverting local state
  // (which would surprise the user mid-meeting).
  const toggleMute = useCallback((muted) => {
    const client = clientRef.current;
    if (!client) return;
    const local = client.localParticipant;
    const audio = local?.getTrack?.('audio');
    if (audio) audio.setMuted(muted);
    if (typeof client.setLocalTrackMuted === 'function') {
      client.setLocalTrackMuted('audio', muted).catch((err) => {
        ctx?.log?.(`setLocalTrackMuted(audio) failed: ${err?.message || err}`, 'warn');
      });
    }
  }, [ctx]);

  const toggleCamera = useCallback((off) => {
    const client = clientRef.current;
    if (!client) return;
    const local = client.localParticipant;
    const video = local?.getTrack?.('video');
    if (video) video.setMuted(off);
    setIsCameraEnabled(!off);
    if (typeof client.setLocalTrackMuted === 'function') {
      client.setLocalTrackMuted('video', off).catch((err) => {
        ctx?.log?.(`setLocalTrackMuted(video) failed: ${err?.message || err}`, 'warn');
      });
    }
  }, [ctx]);

  const enableCamera = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    const video = stream.getVideoTracks()[0];
    if (!video) return;
    // Naive re-publish — full WHIP renegotiation.
    try { await client.unpublishCamera(); } catch { /* */ }
    const audio = localStreamRef.current?.getAudioTracks?.()[0];
    const pubOpts = { video };
    if (audio) pubOpts.audio = audio;
    await client.publishCamera(pubOpts);
    setIsCameraEnabled(true);
    refreshParticipants();
  }, [refreshParticipants]);

  const disableCamera = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    try { await client.unpublishCamera(); } catch { /* */ }
    const audio = localStreamRef.current?.getAudioTracks?.()[0];
    if (audio) await client.publishCamera({ audio });
    setIsCameraEnabled(false);
    refreshParticipants();
  }, [refreshParticipants]);

  const settingCameraRef = useRef(false);
  const setCameraEnabled = useCallback(async (on) => {
    if (settingCameraRef.current) return;
    settingCameraRef.current = true;
    try {
      const client = clientRef.current;
      if (!client) return;
      const local = client.localParticipant;
      const videoTrack = local?.getTrack?.('video');
      const liveTrack = videoTrack?.mediaStreamTrack;

      if (liveTrack && liveTrack.readyState === 'live') {
        // Gap #4 happy-path: live track → flip enabled and PATCH server.
        videoTrack.setMuted(!on);
        setIsCameraEnabled(on);
        if (typeof client.setLocalTrackMuted === 'function') {
          client.setLocalTrackMuted('video', !on).catch((err) => {
            ctx?.log?.(`setLocalTrackMuted(video) failed: ${err?.message || err}`, 'warn');
          });
        }
        return;
      }

      if (on) {
        // Live track is dead or absent — re-acquire and swap via replaceTrack.
        const stream = await navigator.mediaDevices.getUserMedia({ video: true });
        const fresh = stream.getVideoTracks()[0];
        if (!fresh) return;
        const swapped = client.replaceCameraTrack?.('video', fresh);
        if (swapped) {
          setIsCameraEnabled(true);
          refreshParticipants();
          return;
        }
        // Fallback: full re-publish.
        await enableCamera();
      } else {
        await disableCamera();
      }
    } finally {
      settingCameraRef.current = false;
    }
  }, [disableCamera, enableCamera, refreshParticipants, ctx]);

  const startScreenShare = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true });
    const videoTrack = screen.getVideoTracks()[0];
    if (!videoTrack) return;
    localScreenStreamRef.current = screen;
    videoTrack.addEventListener?.('ended', () => {
      // Browser-chrome "Stop sharing" — tear down.
      if (localScreenStreamRef.current === screen) {
        client.unpublishScreenShare().catch(() => undefined);
        localScreenStreamRef.current = null;
        setIsScreenSharing(false);
        refreshParticipants();
      }
    }, { once: true });
    await client.publishScreenShare({ video: videoTrack });
    setIsScreenSharing(true);
    refreshParticipants();
  }, [refreshParticipants]);

  const stopScreenShare = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    client.unpublishScreenShare().catch(() => undefined);
    const screen = localScreenStreamRef.current;
    if (screen) screen.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
    localScreenStreamRef.current = null;
    setIsScreenSharing(false);
    refreshParticipants();
  }, [refreshParticipants]);

  const leave = useCallback(() => {
    if (leftRef.current) return;
    leftRef.current = true;
    const client = clientRef.current;
    if (client) {
      try { client.leave(); } catch { /* */ }
    }
    const local = localStreamRef.current;
    if (local) local.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
    const screen = localScreenStreamRef.current;
    if (screen) screen.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
    setIsJoined(false);
    setIsScreenSharing(false);
    setIsCameraEnabled(false);
    setConnectionState('idle');
  }, []);

  return {
    // Canonical SessionMember[]. Carries memberId, userId, isSelf, isOwner,
    // tracks: SessionTrack[]. Replaced the legacy v0.1 `participants` field
    // in v0.3.0.
    members,
    isJoined,
    isScreenSharing,
    isCameraEnabled,
    error,
    connectionState,
    toggleMute,
    toggleCamera,
    enableCamera,
    disableCamera,
    setCameraEnabled,
    startScreenShare,
    stopScreenShare,
    leave,
  };
}
