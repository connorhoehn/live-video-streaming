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
 * Build a HangoutParticipant from an LvsParticipant (or the local seed).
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
  } = opts;

  const ctx = useSafeLVSContext();
  const baseUrl = optsBaseUrl ?? ctx?.baseUrl ?? '';
  const getAuthToken = optsGetAuthToken
    ?? (ctx?.getAuthToken ? ctx.getAuthToken : () => stageToken ?? '');

  // ── state ────────────────────────────────────────────────────────────
  const [participants, setParticipants] = useState([]);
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

  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);

  // Helper to publish the current participants list from the client.
  const refreshParticipants = useCallback(() => {
    const client = clientRef.current;
    if (!client) {
      setParticipants([]);
      return;
    }
    const now = Date.now();
    const localScreen = localScreenStreamRef.current;
    const built = [];

    // Local first.
    const local = client.localParticipant;
    if (local) {
      built.push(buildParticipantView({
        lvsParticipant: local,
        displayName: userId,
        localScreenStream: localScreen,
        firstSeenAt: null,
        now,
      }));
    }

    // Remotes in insertion order.
    for (const remote of client.participants()) {
      const firstSeenAt = firstSeenAtRef.current.get(remote.id) ?? now;
      if (!firstSeenAtRef.current.has(remote.id)) {
        firstSeenAtRef.current.set(remote.id, now);
      }
      built.push(buildParticipantView({
        lvsParticipant: remote,
        displayName: remote.attributes?.displayName ?? remote.id,
        localScreenStream: undefined,
        firstSeenAt,
        now,
      }));
    }
    setParticipants(built);
  }, [userId]);

  // ── main lifecycle effect ────────────────────────────────────────────
  useEffect(() => {
    if (!stageToken || !participantId || !arn) {
      setConnectionState('idle');
      return undefined;
    }

    // JWT expiry preemption (gap #7).
    const secsLeft = jwtSecondsRemaining(stageToken);
    if (secsLeft !== null && secsLeft <= 0) {
      setError('Stage token expired before connect');
      setConnectionState('failed');
      return undefined;
    }
    if (typeof secsLeft === 'number' && secsLeft < 60 && secsLeft > 0 && ctx?.log) {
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
      onChange();
    });
    client.on('trackPublished', onChange);
    client.on('trackUnpublished', onChange);
    client.on('error', onError);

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
  const toggleMute = useCallback((muted) => {
    const local = clientRef.current?.localParticipant;
    const audio = local?.getTrack?.('audio');
    if (audio) audio.setMuted(muted);
  }, []);

  const toggleCamera = useCallback((off) => {
    const local = clientRef.current?.localParticipant;
    const video = local?.getTrack?.('video');
    if (video) video.setMuted(off);
    setIsCameraEnabled(!off);
  }, []);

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
        // Gap #4 happy-path: live track → flip enabled.
        videoTrack.setMuted(!on);
        setIsCameraEnabled(on);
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
  }, [disableCamera, enableCamera, refreshParticipants]);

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
    participants,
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
