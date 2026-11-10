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
import { EMPTY_SPEAKER_STATE, reduceSpeakerState, speakingParticipantIds } from './activeSpeaker.js';

const EMPTY_VIEWER_COUNT = Object.freeze({ viewerCount: null, approximate: false });
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeArn, jwtSecondsRemaining } from './jwt.js';
import { makeLazyRefreshGetAuthToken } from './tokenRefresh.js';
import { fetchIceServers } from './transport.js';
import { EMPTY_PUBLISH_STATE, reducePublishState, isPublishRevokedError } from './publishPermission.js';

const DEFAULT_MEDIA = {
  video: { width: { ideal: 1280 }, height: { ideal: 720 } },
  audio: true,
};

// Tab-backgrounded recovery — see useEffect block tagged 'visibility
// recovery'. Browsers throttle backgrounded RTC streams and fire W3C
// `unmute` unreliably when the tab returns. These thresholds drive a
// belt-and-suspenders refresh so consumers don't sit on a stale `muted`
// reading after a refocus. Override via opts.visibilityRecoveryConfig
// if a consumer needs to tune.
export const VISIBILITY_RECOVERY_THRESHOLD_MS = 5_000;
export const VISIBILITY_RECOVERY_DELAYED_NUDGE_MS = 2_000;

/**
 * Decide whether a refocus warrants a visibility-recovery refresh.
 * Pure helper so the policy is unit-testable without React.
 *
 *   - If the tab was never marked hidden, no recovery (cold-mount,
 *     re-mount in the same session).
 *   - If the hidden window was shorter than threshold, no recovery
 *     (Alt-Tab flicker shouldn't repaint the world).
 *   - Otherwise the hidden duration is long enough that the W3C
 *     unmute may have been swallowed → refresh.
 *
 * @param {number|null} hiddenSinceMs  Date.now() when 'hidden' fired,
 *                                     or null if the tab is current.
 * @param {number} nowMs               Date.now() at refocus.
 * @param {number} thresholdMs         Minimum hidden duration that
 *                                     triggers a refresh.
 * @returns {boolean}
 */
export function _shouldRecoverOnRefocus(hiddenSinceMs, nowMs, thresholdMs) {
  if (typeof hiddenSinceMs !== 'number' || !Number.isFinite(hiddenSinceMs)) return false;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return false;
  if (typeof thresholdMs !== 'number' || thresholdMs < 0) return false;
  return (nowMs - hiddenSinceMs) >= thresholdMs;
}

/**
 * Reconcile per-track mute/unmute/ended subscriptions against a fresh
 * view of which tracks are still attached to a member. Pure helper —
 * the hook holds the subs Map in a ref and passes it in.
 *
 *   - Listeners on tracks no longer in `seenTracks` are detached and
 *     removed from the Map. This is the cleanup path that fires when a
 *     participant leaves (their tracks fall out of every member view)
 *     OR a single track unpublishes / gets replaced.
 *   - Listeners on newly-seen tracks are attached. Idempotent — a track
 *     already in the Map is left alone, so reconcile is safe to call
 *     after every member-view refresh.
 *
 * Returning to safe state on participant.left is the key invariant that
 * proves the SDK contract for bug class #2 (hang-up ghosts) is sound:
 * after a participant disappears, the Map shrinks AND every detach
 * thunk fires.
 *
 * @param {Map} subsMap                    trackSubsRef.current — mutated
 *                                         in place
 * @param {Set} seenTracks                 LvsTracks present in the current
 *                                         member view
 * @param {() => void} scheduleRefresh     called from mute/unmute/ended
 *                                         to drive a re-render
 */
export function _reconcileTrackSubs(subsMap, seenTracks, scheduleRefresh) {
  // Detach listeners on tracks no longer in the seen set.
  for (const [track, off] of [...subsMap.entries()]) {
    if (!seenTracks.has(track)) {
      try { off(); } catch { /* */ }
      subsMap.delete(track);
    }
  }
  // Attach listeners on newly-seen tracks.
  for (const track of seenTracks) {
    if (subsMap.has(track)) continue;
    if (!track || typeof track.on !== 'function') continue;
    const onMute = () => { scheduleRefresh?.(); };
    const onUnmute = () => { scheduleRefresh?.(); };
    const onEnded = () => { scheduleRefresh?.(); };
    try { track.on('mute', onMute); } catch { /* */ }
    try { track.on('unmute', onUnmute); } catch { /* */ }
    try { track.on('ended', onEnded); } catch { /* */ }
    subsMap.set(track, () => {
      try { track.off?.('mute', onMute); } catch { /* */ }
      try { track.off?.('unmute', onUnmute); } catch { /* */ }
      try { track.off?.('ended', onEnded); } catch { /* */ }
    });
  }
}

/**
 * Prune participant-scoped state when a participant leaves. Pure helper
 * over Maps held by the hook in refs (firstSeenAtRef, memberOwnerRef).
 *
 * Without this, a participant who leaves mid-call leaves their entry
 * behind in firstSeenAtRef (causing late-arrival heuristics to misread
 * recycled participantIds as already-seen) and memberOwnerRef (which
 * can route owner-bound UI affordances to a ghost member). Bug class
 * #2 (hang-up ghosts).
 *
 * @param {string} participantId  LvsParticipant.id of the leaver
 * @param {Map} firstSeenAtRefMap firstSeenAtRef.current
 * @param {Map} memberOwnerRefMap memberOwnerRef.current
 */
/**
 * An lvs-client `error` that leaves the client 'failed' but is cured by a
 * rejoin, not a fatal session error: LVS refused the participant token
 * while a leg re-subscribed (lvs-client 0.4.5, `code: 'LVS_AUTH_REJECTED'`),
 * or the SFU stayed unreachable past the client's outage grace — it was
 * restarted or went away mid-call (lvs-client 0.4.6, `'LVS_UNREACHABLE'`).
 * The stage socket's final closes for a kick (4410, `'LVS_KICKED'`) or a
 * refused subscribe (4403, `'LVS_STAGE_FORBIDDEN'`) are not rejoinable — a
 * rejoin would be refused again — so they reach `error`; a final 4401 is
 * `'LVS_AUTH_REJECTED'` and rejoinable with a fresh token.
 * Exported for tests.
 */
export function _isRejoinableClientError(err) {
  return Boolean(err && typeof err === 'object'
    && (err.code === 'LVS_AUTH_REJECTED' || err.code === 'LVS_UNREACHABLE'));
}

export function _pruneParticipantRefs(participantId, firstSeenAtRefMap, memberOwnerRefMap) {
  if (!participantId) return;
  if (firstSeenAtRefMap) firstSeenAtRefMap.delete(participantId);
  if (memberOwnerRefMap) memberOwnerRefMap.delete(participantId);
}

/**
 * Debug seam — stops the hook's currently-published local video track.
 * Exported so e2e harnesses and unit tests can exercise the recovery
 * path that fires when `setCameraEnabled(true)` finds a non-live track
 * and falls into the replaceCameraTrack / re-publish branch.
 *
 * Tries the published track first (client.localParticipant.getTrack
 * ('video').mediaStreamTrack) since it shares identity with the
 * <video>'s srcObject track and is what Playwright assertions read.
 * Falls back to the gUM stream-ref if the client isn't holding a
 * published track yet (cold-start race).
 *
 * Returns true iff at least one live track was successfully stopped.
 *
 * @param {{current: any}} clientRef     ref to LvsClient instance
 * @param {{current: MediaStream|null}} localStreamRef  ref to the gUM stream
 * @returns {boolean}
 */
export function _stopLocalVideoTrack(clientRef, localStreamRef) {
  const client = clientRef && clientRef.current;
  const published = client?.localParticipant?.getTrack?.('video')?.mediaStreamTrack;
  if (published && published.readyState === 'live') {
    try { published.stop(); return true; }
    catch { /* fall through to stream-ref path */ }
  }
  const stream = localStreamRef && localStreamRef.current;
  const tracks = stream?.getVideoTracks?.();
  if (tracks && tracks.length > 0) {
    let stopped = false;
    for (const t of tracks) {
      if (t.readyState !== 'live') continue;
      try { t.stop(); stopped = true; } catch { /* */ }
    }
    return stopped;
  }
  return false;
}

/**
 * Apply an app-supplied camera-video transform to an outgoing track.
 * Pure helper shared by all three camera-acquisition sites (join,
 * enableCamera, setCameraEnabled re-acquire) so the failure policy is
 * unit-testable without React.
 *
 * Contract (mirrors the `transformVideoTrack` option docs in index.d.ts):
 *   - No transform (or no track) → the raw track, untouched.
 *   - Transform returns a track-shaped value → that value is published.
 *   - Transform returns falsy / a non-track value → raw track. An
 *     effects pipeline that silently produced nothing must not blank
 *     the call.
 *   - Transform THROWS → raw track, with a warn via `log`. An effects
 *     failure must never break a call.
 *
 * "Track-shaped" is duck-typed (`.stop` is a function) rather than
 * `instanceof MediaStreamTrack` so canvas-capture tracks, insertable-
 * stream outputs, and test doubles all pass.
 *
 * @param {((track: MediaStreamTrack, info: {reason: string}) => MediaStreamTrack)|undefined} transform
 * @param {MediaStreamTrack|null|undefined} track  raw camera track
 * @param {'join'|'enable-camera'|'reacquire'} reason
 * @param {((msg: string, level?: string) => void)|undefined} log
 * @returns {MediaStreamTrack|null|undefined} the track to publish
 */
export function _applyVideoTransform(transform, track, reason, log) {
  if (typeof transform !== 'function' || !track) return track;
  try {
    const out = transform(track, { reason });
    if (out && typeof out.stop === 'function') return out;
    return track;
  } catch (err) {
    try {
      log?.(
        `transformVideoTrack threw (${reason}): ${err?.message ?? err} — publishing raw camera track`,
        'warn',
      );
    } catch { /* logging must never break the call either */ }
    return track;
  }
}

/**
 * Ownership ledger for local MediaStreamTracks.
 *
 * The hook stops a track ONLY when it acquired that track itself —
 * getUserMedia / getDisplayMedia streams and the output of its own
 * `transformVideoTrack` seam. Tracks the app hands in (a camera the app
 * re-acquired after join, a canvas/effects track, a caller-supplied
 * screen track) are the app's to stop; the hook swaps them out and
 * leaves them running. Before this ledger, `replaceLocalVideoTrack`
 * treated every non-raw published track as a transformed track it
 * owned and stopped it on the next swap — an app-owned camera track
 * replaced by an effects track went dead, and the effects went black.
 *
 * Exported for tests.
 */
export function _createTrackLedger() {
  const owned = new Set();
  const stopOne = (track) => {
    if (!track || !owned.has(track)) return false;
    owned.delete(track);
    try { track.stop(); } catch { /* */ }
    return true;
  };
  return {
    /** Record `track` as hook-acquired. Returns it for chaining. */
    adopt(track) {
      if (track) owned.add(track);
      return track;
    },
    /** Record every track of a hook-acquired stream. Returns the stream. */
    adoptStream(stream) {
      const tracks = stream?.getTracks?.() || [];
      for (const t of tracks) owned.add(t);
      return stream;
    },
    owns(track) { return owned.has(track); },
    /** Stop `track` iff the hook owns it (and forget it). Returns whether it stopped. */
    stop: stopOne,
    /** Stop the hook-owned tracks of `stream`; caller tracks are skipped. */
    stopStream(stream) {
      const tracks = stream?.getTracks?.() || [];
      let stopped = 0;
      for (const t of tracks) if (stopOne(t)) stopped += 1;
      return stopped;
    },
    /** Stop everything the hook still owns (leave / unmount). */
    stopAll() {
      let stopped = 0;
      for (const t of Array.from(owned)) if (stopOne(t)) stopped += 1;
      return stopped;
    },
    get size() { return owned.size; },
  };
}

/**
 * Bookkeeping for a published-video swap (`replaceLocalVideoTrack`).
 * Stops the previously published non-raw track ONLY when the ledger
 * owns it, then records `next` as the published non-raw track — unless
 * `next` is one of the raw local-stream tracks (effects switched off),
 * which the local-stream teardown already covers.
 *
 * Exported for tests.
 */
export function _retirePublishedVideoTrack(ledger, publishedRef, localStream, next) {
  const prev = publishedRef.current;
  if (prev && prev !== next) ledger.stop(prev);
  const rawTracks = localStream?.getVideoTracks?.() || [];
  publishedRef.current = rawTracks.includes(next) ? null : next;
}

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
// J3 (2026-08-22) — stable stream identity across refreshes.
//
// The hand-built fallback below used to do `new MediaStream()` on EVERY
// buildMemberView call. During WHEP warm-up the hook refreshes on each
// W3C mute/unmute (frames starting and stalling), so consumers received
// a brand-new stream object every time, React re-assigned
// `video.srcObject`, and the decoder restarted — the play/pause/play
// choppiness users see for the first seconds of a call. Worse, it was
// self-reinforcing: the restart caused another stall, which fired
// another mute event, which forced another rebuild.
//
// Cache the constructed stream on the participant, keyed by the set of
// track ids it contains. Same tracks => same MediaStream object => React
// leaves srcObject alone and the decoder keeps running.
function stableStream(owner, cacheKey, tracks) {
  const sig = tracks
    .map((t) => (t.mediaStreamTrack && t.mediaStreamTrack.id) || '')
    .sort()
    .join('|');
  const cache = owner[cacheKey];
  if (cache && cache.sig === sig) return cache.stream;
  const stream = new MediaStream();
  for (const t of tracks) {
    try { stream.addTrack(t.mediaStreamTrack); } catch { /* already present */ }
  }
  owner[cacheKey] = { sig, stream };
  return stream;
}

export function buildMemberView({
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
      serverMuted: Boolean(t.serverMuted),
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
    // The participant token's attributes (CreateParticipantToken
    // `attributes`); for a remote member also the server-stamped
    // displayName / userId. A copy: consumers may keep it across renders.
    attributes: { ...(lvsParticipant.attributes || {}) },
    // LVS revoked this member's publishing (lvs-client publishRevoked).
    publishRevoked: Boolean(lvsParticipant.publishRevoked),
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
export function buildParticipantView({
  lvsParticipant,
  displayName,
  localScreenStream,
  firstSeenAt,
  now,
}) {
  // Prefer the receiver-grouped MediaStream the browser already bound to
  // the inbound RTP for remote tracks. Hand-building `new MediaStream([t])`
  // here drops the binding, and the browser's `addtrack` / `mute` /
  // `unmute` events fire ONLY on the original receiver stream — so a
  // consumer-side gate like `streamHasUsableVideo` (which checks
  // `MediaStreamTrack.muted`) sees `muted: true` forever on the hand-
  // built wrapper, even after media physically arrives. lvs-client v0.3.3
  // captures `RTCTrackEvent.streams[0]` on the inbound track event and
  // exposes it as `LvsTrack.inboundStream`. When all camera-kind remote
  // tracks share the same inbound stream (the typical case — both audio
  // and video arrive on one WHEP / one receiver group), use it directly.
  // Falls back to the legacy hand-built path for local tracks (no
  // receiver stream) and for older client builds that don't populate
  // `inboundStream`.
  const cameraTracks = [];
  const screenTracks = [];
  const inboundStreams = new Set();
  for (const track of lvsParticipant.tracks || []) {
    if (track.kind === 'screen') {
      screenTracks.push(track);
    } else if (track.kind === 'audio' || track.kind === 'video') {
      cameraTracks.push(track);
      if (track.inboundStream) inboundStreams.add(track.inboundStream);
    }
  }

  // Use the original receiver stream when (a) it exists and (b) all
  // remote camera tracks agree on it. If they disagree (rare — would
  // mean audio + video came from separate WHEP subscriptions), fall
  // back to a hand-built wrapper but still include every track.
  let cameraStream;
  if (cameraTracks.length > 0 && inboundStreams.size === 1) {
    cameraStream = inboundStreams.values().next().value;
    // Defensive: if the receiver stream is missing a kind we know about
    // (shouldn't happen for a single WHEP, but happens for split-kind
    // subscriptions), add the missing track to it. addTrack is a no-op
    // when the track is already present.
    for (const t of cameraTracks) {
      try { cameraStream.addTrack(t.mediaStreamTrack); } catch { /* already present */ }
    }
  } else {
    cameraStream = stableStream(lvsParticipant, '__cameraStreamCache', cameraTracks);
  }

  let screenStream;
  if (screenTracks.length > 0) {
    // Same preference for screen-share. Screen WHEPs are typically a
    // separate subscription so inboundStream is distinct from camera.
    const screenInbounds = new Set(
      screenTracks.map((t) => t.inboundStream).filter(Boolean),
    );
    if (screenInbounds.size === 1) {
      screenStream = screenInbounds.values().next().value;
      for (const t of screenTracks) {
        try { screenStream.addTrack(t.mediaStreamTrack); } catch { /* already present */ }
      }
    } else {
      screenStream = stableStream(lvsParticipant, '__screenStreamCache', screenTracks);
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

/**
 * Open the local camera and microphone, and do not let a busy camera cost you
 * the call.
 *
 * Another app holding the webcam — a second tab, Zoom, Photo Booth — rejects
 * the whole getUserMedia, so asking for video AND audio got you neither and
 * the call ended before it started. Observed in the browser as
 * NotReadableError "Could not start video source", after which the session
 * goes to `failed` and HangoutOverlay tears it down: a call button that
 * appears to do nothing, with the real reason never reaching the person.
 *
 * Audio is the part of a call that carries the meeting, so a camera that
 * cannot be opened is reported and stepped over. Every other failure stays
 * fatal — a refused permission or a machine with no devices leaves nothing to
 * join with, and pretending otherwise would only move the confusion later.
 *
 * @param {MediaStreamConstraints} constraints
 * @returns {Promise<{stream: MediaStream|null, videoUnavailable: string|null, error: string|null}>}
 */
export async function acquireLocalMedia(constraints) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    return { stream, videoUnavailable: null, error: null };
  } catch (e) {
    const name = (e && e.name) || '';
    // The camera exists and was granted, but something else is using it.
    // TrackStartError is the older Chrome spelling; AbortError shows up when
    // the OS hands back a device it cannot start.
    const cameraBusy = name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError';
    const canDropVideo = Boolean(constraints.video) && Boolean(constraints.audio);
    if (!cameraBusy || !canDropVideo) {
      return { stream: null, videoUnavailable: null, error: (e && e.message) || String(e) };
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints.audio, video: false });
      return { stream, videoUnavailable: 'Camera unavailable — joined with audio only.', error: null };
    } catch (audioErr) {
      return { stream: null, videoUnavailable: null, error: (audioErr && audioErr.message) || String(audioErr) };
    }
  }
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
    // RTCConfiguration passed to every WHEP/WHIP RTCPeerConnection. Three
    // resolution modes:
    //   1. Explicit `rtcConfig` (escape hatch): used as-is, no auto-fetch.
    //      Pass this in production behind real NAT when you want full
    //      control over TURN credentials.
    //   2. `autoFetchIceServers: true` (default `true`): fetches
    //      `${baseUrl}/api/ice-servers` on mount and uses what the SFU
    //      returns. The SFU is the authoritative source — operators
    //      configure TURN/STUN via env (TURN_PUBLIC_URL / STUN_PUBLIC_URL)
    //      and every client gets the same config without code changes.
    //   3. Neither: lvs-client falls back to its safe `{ iceServers: [] }`
    //      default — correct for SFU-only architectures (the browser
    //      never hole-punches a peer; it only dials the SFU directly).
    rtcConfig: optsRtcConfig,
    autoFetchIceServers = true,
    // Camera-video transform seam (v0.6.0). Applied to the outgoing
    // camera track right before publish/replace at all three acquisition
    // sites (join / enableCamera / setCameraEnabled re-acquire). Screen
    // share (getDisplayMedia) is never transformed. See
    // `_applyVideoTransform` for the failure policy.
    transformVideoTrack,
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

  // Resolved RTCConfiguration that will be threaded into LvsClient (and
  // from there into every WHEP/WHIP RTCPeerConnection). Three paths:
  //   1. Caller passed explicit `rtcConfig` → use as-is.
  //   2. `autoFetchIceServers` (default true) → start as undefined; the
  //      main lifecycle effect fetches `/api/ice-servers` from baseUrl
  //      before constructing LvsClient and sets it via state. While
  //      fetching, LvsClient is held back — no half-configured PCs.
  //   3. autoFetch off + no explicit config → undefined, so LvsClient
  //      falls back to its safe `{ iceServers: [] }` default.
  const [fetchedRtcConfig, setFetchedRtcConfig] = useState(null);
  const resolvedRtcConfig = optsRtcConfig
    ?? (autoFetchIceServers ? fetchedRtcConfig : undefined);

  // ── state ────────────────────────────────────────────────────────────
  // `members` is the canonical SessionMember-shaped view (memberId, userId,
  // isSelf, isOwner, tracks). The legacy `participants` field was removed
  // in v0.3.0; consumers read `members` directly.
  const [members, setMembers] = useState([]);
  const [isJoined, setIsJoined] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [isCameraEnabled, setIsCameraEnabled] = useState(false);
  const [error, setError] = useState(null);
  // Set when the call is UP but the camera could not be opened. Deliberately
  // NOT `error`: consumers treat that as fatal, and HangoutOverlay ends the
  // whole session on it — which is how a busy webcam used to destroy a call
  // that had perfectly good audio.
  const [videoUnavailable, setVideoUnavailable] = useState(null);
  const [connectionState, setConnectionState] = useState('idle');
  // The LOCAL publisher's transport quality — 'excellent' | 'good' | 'fair' |
  // 'poor' | 'stalled' | 'unknown'. `stalled` is the one that is not a tier:
  // it means our own media stopped leaving the machine, which the four rate-
  // derived tiers structurally cannot say (when packets stop, loss/jitter/rtt
  // freeze at their last healthy values instead of getting worse).
  //
  // This is deliberately separate from `connectionState`: signalling can be
  // perfectly healthy — the WS up, the PC 'connected', isJoined true — while
  // nothing at all reaches the audience. Before this, every consumer's only
  // signal was isJoined, so a broadcaster with a dead uplink was still shown
  // as live.
  const [localConnectionQuality, setLocalConnectionQuality] = useState('unknown');
  // Server-side dominant speaker + audio levels (LVS active-speaker frames
  // via lvs-client >= 0.5.x). Stays empty against an older SDK or server.
  const [speakers, setSpeakers] = useState(EMPTY_SPEAKER_STATE);
  // The channel's cluster-wide audience from lvs-client's viewerCountChanged
  // (LVS `viewer-count.changed`); null until the server has announced it.
  const [viewers, setViewers] = useState(EMPTY_VIEWER_COUNT);
  // The local participant's publish permission (lvs-client publishRevoked /
  // publishGranted). A revocation keeps the call up as a viewer.
  const [publishState, setPublishState] = useState(EMPTY_PUBLISH_STATE);
  const publishRevokedRef = useRef(false);
  const [, setNowTick] = useState(0);  // forces re-render for subscriberMs

  // ── refs ─────────────────────────────────────────────────────────────
  const clientRef = useRef(null);
  const preferredVideoLayersRef = useRef(null);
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

  // transformVideoTrack is read through a ref (like the other callback
  // options) and is deliberately NOT in the main lifecycle effect's dep
  // array — an app toggling its effects callback identity must never
  // tear down and re-join the call. The latest closure is picked up on
  // the next acquisition site (join / enableCamera / re-acquire) or via
  // replaceLocalVideoTrack.
  const transformVideoTrackRef = useRef(transformVideoTrack);
  useEffect(() => { transformVideoTrackRef.current = transformVideoTrack; }, [transformVideoTrack]);

  // Ownership ledger: every track the hook acquires (gUM / getDisplayMedia
  // streams, its own transform output) is adopted here, and every stop
  // in this hook goes through it — so a track the APP handed in
  // (replaceLocalVideoTrack, startScreenShare(track)) is never stopped
  // by the hook. See _createTrackLedger.
  const ledgerRef = useRef(null);
  if (!ledgerRef.current) ledgerRef.current = _createTrackLedger();
  const ledger = ledgerRef.current;

  // The video track currently published when it is NOT one of the raw
  // gUM tracks (null otherwise): either the hook's own distinct
  // transform output or an app-supplied track from
  // replaceLocalVideoTrack. Every path that discards the published
  // video track (join-effect cleanup, leave(), enableCamera /
  // setCameraEnabled / replaceLocalVideoTrack) retires it through the
  // ledger, which stops it only when the hook acquired it.
  const publishedTransformedTrackRef = useRef(null);

  // Retire the currently-published non-raw track (if any): stopped when
  // hook-owned, merely forgotten when app-supplied. Safe to call on every
  // teardown path — a no-op when the raw track is published.
  const stopPublishedTransformedTrack = useCallback(() => {
    const t = publishedTransformedTrackRef.current;
    publishedTransformedTrackRef.current = null;
    ledger.stop(t);
  }, [ledger]);

  const arn = useMemo(() => decodeArn(stageToken), [stageToken]);

  // Per-track W3C event subscriptions. Map<LvsTrack, () => void> where the
  // value is the unsubscribe thunk that removes all of our listeners on
  // that track. Refilled on every refreshParticipants() so a track that's
  // been replaced (replaceTrack) or removed (unpublish) is cleaned up.
  //
  // Why this exists: the browser fires `mute` / `unmute` / `ended` on the
  // inbound MediaStreamTrack as decoded frames start/stop flowing. As of
  // lvs-client v0.4.1 those events are bridged onto LvsTrack itself, but
  // the React hook layer still needs to listen — without re-running
  // refreshParticipants() the `members` state's SessionTrack[] stays at
  // the cached `muted` value forever and the consumer's tile never re-
  // renders when the producer un-mutes.
  const trackSubsRef = useRef(new Map());
  // Re-entrancy guard so a mute/unmute event firing synchronously during
  // refreshParticipants() (which re-attaches listeners) doesn't recurse.
  const refreshingRef = useRef(false);
  // Schedule a microtask-deferred refresh so multiple synchronous track
  // events (mute + unmute storm during a renegotiation) coalesce.
  const refreshScheduledRef = useRef(false);

  // Schedule a microtask-deferred refresh. Coalesces a burst of track-
  // level mute/unmute events into a single state update.
  const scheduleRefresh = useCallback(() => {
    if (refreshScheduledRef.current) return;
    refreshScheduledRef.current = true;
    queueMicrotask(() => {
      refreshScheduledRef.current = false;
      // refreshParticipants is recreated each render — read from the
      // closure-bound ref so we always run the latest one.
      const fn = refreshParticipantsRef.current;
      if (typeof fn === 'function') fn();
    });
  }, []);

  // Reconcile the per-track event listeners against the current track
  // population. Listeners on tracks that disappeared (unpublished / left)
  // are removed; listeners on newly-attached tracks are added. Each track
  // gets ONE listener per event regardless of how many refreshes happen
  // — the unsubscribe thunk in trackSubsRef.current covers idempotency.
  // Delegates to the pure helper `_reconcileTrackSubs` so the lifecycle
  // invariant (cleanup-on-participant-left) is unit-testable without
  // React-DOM.
  const reconcileTrackSubs = useCallback((seenTracks) => {
    _reconcileTrackSubs(
      trackSubsRef.current,
      seenTracks,
      () => { if (!refreshingRef.current) scheduleRefresh(); },
    );
  }, [scheduleRefresh]);

  // Forward declaration for scheduleRefresh's closure (refreshParticipants
  // is defined below as a useCallback). The ref is updated in the same
  // useEffect that wires up the LvsClient.
  const refreshParticipantsRef = useRef(null);

  // Publish the current `members` list from the client. Builds the
  // canonical SessionMember view from each LvsParticipant snapshot.
  const refreshParticipants = useCallback(() => {
    const client = clientRef.current;
    if (!client) {
      setMembers([]);
      // Clear all track subs when there's no client.
      reconcileTrackSubs(new Set());
      return;
    }
    refreshingRef.current = true;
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
        // 2026-08-24: prefer the SFU-stamped app userId (from the token's
        // `sub`, carried on producer.added) over the member.owner.changed
        // cache. That cache only fills for the same-user multi-tab
        // arbitration case, so before this fallback `userId` on a remote
        // member was null for essentially every real peer — which is why
        // an application-level "carol left" could not be matched to a tile.
        userIdForView = cached?.userId ?? lvsP.attributes?.userId ?? null;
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

    // Collect every LvsTrack we just walked so reconcileTrackSubs can
    // attach / detach W3C event listeners. This bridges the gap where
    // the browser fires mute/unmute on the inbound MediaStreamTrack (live
    // decoder state) but lvs-client only updates `_muted` from server
    // envelopes — without these listeners, members[i].tracks[k].muted
    // would stay stale and the consumer's tile wouldn't re-render when
    // the producer un-mutes mid-call.
    const seenTracks = new Set();
    if (local) {
      for (const t of local.tracks || []) seenTracks.add(t);
    }
    for (const remote of client.participants()) {
      for (const t of remote.tracks || []) seenTracks.add(t);
    }
    reconcileTrackSubs(seenTracks);

    setMembers(builtMembers);
    refreshingRef.current = false;
  }, [userId, reconcileTrackSubs]);

  // Keep the ref pointing at the latest refreshParticipants so the
  // microtask-deferred scheduleRefresh always runs the current closure.
  useEffect(() => {
    refreshParticipantsRef.current = refreshParticipants;
  }, [refreshParticipants]);

  // ── auto-fetch ICE servers from the SFU ──────────────────────────────
  // Runs once per (baseUrl, autoFetchIceServers, optsRtcConfig) tuple.
  // Skips when the caller supplied `rtcConfig` explicitly (no need to
  // talk to the SFU) or when autoFetch is disabled. Stores the resolved
  // value in `fetchedRtcConfig` so the main lifecycle effect re-runs and
  // constructs LvsClient with the right config.
  useEffect(() => {
    if (optsRtcConfig || !autoFetchIceServers || !baseUrl) {
      setFetchedRtcConfig(null);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      const iceServers = await fetchIceServers({ baseUrl, getAuthToken });
      if (cancelled) return;
      setFetchedRtcConfig({ iceServers });
    })();
    return () => { cancelled = true; };
  }, [baseUrl, autoFetchIceServers, optsRtcConfig, getAuthToken]);

  // ── main lifecycle effect ────────────────────────────────────────────
  useEffect(() => {
    if (!stageToken || !participantId || !arn) {
      setConnectionState('idle');
      return undefined;
    }
    // Wait until ICE config is resolved (or known-skipped). Without this
    // gate, LvsClient gets constructed with `rtcConfig: undefined`, falls
    // back to lvs-client's safe default, and a later config refresh would
    // require a full reconnect.
    if (autoFetchIceServers && !optsRtcConfig && fetchedRtcConfig === null) {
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
      rtcConfig: resolvedRtcConfig,
      // A layer preference made before this client existed (the app's
      // chrome decided it while the session was still connecting).
      preferredVideoLayers: preferredVideoLayersRef.current,
    });
    clientRef.current = client;
    publishRevokedRef.current = client.publishRevoked === true;
    setPublishState((st) => reducePublishState(st, {
      type: 'reset', canPublish: client.canPublish, publishRevoked: client.publishRevoked,
    }));

    // Wire events → React state.
    const onConnState = (state) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      // Map lvs-client's lower-level state to our aggregate.
      if (state === 'connected') setConnectionState('connected');
      else if (state === 'connecting') setConnectionState('connecting');
      // 2026-08-22 — ICE recovery aggregate. The client now emits
      // 'reconnecting' while any WHEP leg runs its recovery ladder;
      // dropping it here left the documented aggregate state dead and
      // the ReconnectingBanner never fired on network hiccups.
      else if (state === 'reconnecting') setConnectionState('reconnecting');
      // lvs-client 0.4.5: a leg whose re-subscribe LVS refused (401/403)
      // fails the client — surface it so the app offers Rejoin instead of
      // leaving that person's tile dark.
      else if (state === 'failed') setConnectionState('failed');
      else if (state === 'disconnected') setConnectionState('failed');
    };
    const onChange = () => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      refreshParticipants();
    };
    const onError = (err) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      // LVS refused the token while a leg re-subscribed (lvs-client 0.4.5):
      // the client is already 'failed', and a rejoin with a fresh token is
      // the remedy. `error` means a fatal session error to apps (they end
      // the call on it), so keep this one out of it — connectionState
      // 'failed' alone is what drives their Rejoin surface.
      if (_isRejoinableClientError(err)) {
        ctx?.log?.(err.message, 'warn');
        return;
      }
      setError(typeof err === 'string' ? err : (err?.message ?? String(err)));
    };

    client.on('connectionStateChanged', onConnState);
    client.on('participantJoined', onChange);
    // F4: attribute changes on an EXISTING participant (displayName
    // arriving with a later producer) must re-render tiles too.
    client.on('participantUpdated', onChange);
    // Server producer-state envelopes (mute/camera-off) update
    // track._state without any W3C decoder transition — the avatar↔video
    // swap must re-render from THIS event, not wait for frames to
    // (re)start. Without it, camera-back-on tiles stayed avatars until
    // an unrelated refresh.
    client.on('producerStateChanged', onChange);
    client.on('participantLeft', (e) => {
      _pruneParticipantRefs(
        e.participant.id,
        firstSeenAtRef.current,
        memberOwnerRef.current,
      );
      onChange();
    });
    client.on('trackPublished', onChange);
    client.on('trackUnpublished', onChange);
    client.on('error', onError);
    // Server-side speaker detection. Ids are LvsParticipant ids — the same
    // value as SessionMember.participantId.
    client.on('activeSpeakerChanged', (e) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      setSpeakers((s) => reduceSpeakerState(s, { type: 'dominant', participantId: e && e.participantId }));
    });
    client.on('viewerCountChanged', (e) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      if (!e || !Number.isSafeInteger(e.viewerCount)) return;
      const approximate = e.approximate === true;
      setViewers((v) => (v.viewerCount === e.viewerCount && v.approximate === approximate
        ? v
        : { viewerCount: e.viewerCount, approximate }));
    });
    client.on('audioLevels', (e) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      const levels = ((e && e.levels) || []).map((l) => ({
        participantId: l.participant && l.participant.id,
        audioLevel: l.audioLevel,
      }));
      setSpeakers((s) => reduceSpeakerState(s, { type: 'levels', levels }));
    });
    // Connection quality. lvs-client has emitted this since the quality
    // monitor shipped and NOTHING consumed it — the same shape of dead
    // signal as the 'recovering' leg state above. Two distinct jobs here:
    //
    //   - local participant → our own upload's tier, surfaced as
    //     `connectionQuality` / `mediaStalled` so a broadcaster can be told
    //     their media stopped.
    //   - remote participant → lvs-client has already written the new tier
    //     onto the LvsParticipant; we only need to rebuild the member views
    //     so `member.connectionQuality` stops being whatever it was at the
    //     last unrelated refresh.
    const onQuality = (e) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      if (e?.participant?.isLocal) {
        setLocalConnectionQuality(e.connectionQuality ?? 'unknown');
        return;
      }
      refreshParticipants();
    };
    client.on('connectionQualityChanged', onQuality);

    // Publish control. For the local participant lvs-client has already
    // released its publishers (LVS closed the transports) when this fires;
    // the hook releases the media it acquired, so the camera light goes
    // off, and stays joined as a viewer. Nothing republishes until the app
    // calls startPublishing() after a grant.
    client.on('publishRevoked', (e) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      if (e && e.isLocal) {
        publishRevokedRef.current = true;
        setPublishState((st) => reducePublishState(st, { type: 'revoked', reason: e.reason }));
        stopPublishedTransformedTrack();
        ledger.stopAll();
        localStreamRef.current = null;
        localScreenStreamRef.current = null;
        setIsCameraEnabled(false);
        setIsScreenSharing(false);
        ctx?.log?.(`publishing revoked${e.reason ? `: ${e.reason}` : ''}`, 'warn');
      }
      refreshParticipants();
    });
    client.on('publishGranted', (e) => {
      if (cancelled || effectEpochRef.current !== epoch) return;
      if (e && e.isLocal) {
        publishRevokedRef.current = false;
        setPublishState((st) => reducePublishState(st, { type: 'granted' }));
      }
      refreshParticipants();
    });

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
        const acquired = await acquireLocalMedia(constraints);
        if (!acquired.stream) throw new Error(`getUserMedia failed: ${acquired.error}`);
        if (acquired.videoUnavailable) setVideoUnavailable(acquired.videoUnavailable);
        const stream = ledger.adoptStream(acquired.stream);
        if (cancelled || effectEpochRef.current !== epoch) {
          ledger.stopStream(stream);
          return;
        }
        localStreamRef.current = stream;

        // 2. Connect (opens StageDiscovery WS).
        await client.connect();
        if (cancelled || effectEpochRef.current !== epoch) return;

        // 3. Publish camera tracks. The video track runs through the
        // optional transformVideoTrack seam (read via ref — see decl);
        // the RAW track stays in localStreamRef and is stopped on
        // teardown, while a DISTINCT transformed track is tracked in
        // publishedTransformedTrackRef for the same teardown paths.
        const audio = stream.getAudioTracks()[0];
        const rawVideo = stream.getVideoTracks()[0];
        const video = _applyVideoTransform(
          transformVideoTrackRef.current, rawVideo, 'join', ctx?.log,
        );
        publishedTransformedTrackRef.current =
          (video && video !== rawVideo) ? ledger.adopt(video) : null;
        const pubOpts = {};
        if (audio) pubOpts.audio = audio;
        if (video) pubOpts.video = video;
        let published = true;
        if (Object.keys(pubOpts).length > 0) {
          try {
            await client.publishCamera(pubOpts);
          } catch (pubErr) {
            // Publishing is revoked for this participant (a rejoin after a
            // revoke): join as a viewer. The publishRevoked handler has
            // released the media; LVS would refuse any retry.
            if (!isPublishRevokedError(pubErr)) throw pubErr;
            published = false;
          }
        }

        if (cancelled || effectEpochRef.current !== epoch) return;
        setIsJoined(true);
        setIsCameraEnabled(published && Boolean(video && video.readyState === 'live'));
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
      // Tear down all per-track W3C event listeners. The tracks themselves
      // are stopped by client.destroy() below; we just need to drop our
      // hook-level subscriptions so they don't dangle.
      for (const off of trackSubsRef.current.values()) {
        try { off(); } catch { /* */ }
      }
      trackSubsRef.current.clear();
      try { client.leave(); } catch { /* */ }
      try { client.destroy(); } catch { /* */ }
      // Stop every track the hook acquired — the raw gUM stream, any
      // re-acquired camera, its own transform output, its own
      // getDisplayMedia share — and nothing the app handed in.
      stopPublishedTransformedTrack();
      ledger.stopAll();
      localStreamRef.current = null;
      localScreenStreamRef.current = null;
      firstSeenAtRef.current.clear();
      clientRef.current = null;
      publishRevokedRef.current = false;
      setPublishState(EMPTY_PUBLISH_STATE);
      setIsJoined(false);
      setIsScreenSharing(false);
      setIsCameraEnabled(false);
      setConnectionState('idle');
      // A stall reading must not outlive the session it described.
      setLocalConnectionQuality('unknown');
      setSpeakers(EMPTY_SPEAKER_STATE);
      setViewers(EMPTY_VIEWER_COUNT);
    };
  // We intentionally exclude refreshParticipants from deps — it's
  // ref-stable enough for our purposes via useCallback above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageToken, participantId, arn, baseUrl, resolvedRtcConfig]);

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
    // Revoked: no republish (LVS would refuse it); startPublishing() after a grant.
    if (!client || publishRevokedRef.current) return;
    const stream = ledger.adoptStream(
      await navigator.mediaDevices.getUserMedia({ video: true }),
    );
    const rawVideo = stream.getVideoTracks()[0];
    if (!rawVideo) return;
    const video = _applyVideoTransform(
      transformVideoTrackRef.current, rawVideo, 'enable-camera', ctx?.log,
    );
    // Naive re-publish — full WHIP renegotiation.
    try { await client.unpublishCamera(); } catch { /* */ }
    // The previously-published non-raw track (if any) is being
    // discarded along with the old raw track — retire it (stopped only
    // when hook-owned), then record the new one.
    stopPublishedTransformedTrack();
    publishedTransformedTrackRef.current =
      (video && video !== rawVideo) ? ledger.adopt(video) : null;
    const audio = localStreamRef.current?.getAudioTracks?.()[0];
    const pubOpts = { video };
    if (audio) pubOpts.audio = audio;
    await client.publishCamera(pubOpts);
    setIsCameraEnabled(true);
    refreshParticipants();
  }, [refreshParticipants, stopPublishedTransformedTrack, ledger, ctx]);

  const disableCamera = useCallback(async () => {
    const client = clientRef.current;
    if (!client || publishRevokedRef.current) return;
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
      if (!client || publishRevokedRef.current) return;
      // join's publishCamera may still be negotiating (this is called
      // ~15 ms after join in practice). Let it land first: the track is
      // then live and this is a plain unmute, instead of "no track" →
      // gUM → unpublish + republish on top of the join publisher.
      await client.whenCameraIdle?.();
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
        const stream = ledger.adoptStream(
          await navigator.mediaDevices.getUserMedia({ video: true }),
        );
        const rawFresh = stream.getVideoTracks()[0];
        if (!rawFresh) { ledger.stopStream(stream); return; }
        const fresh = _applyVideoTransform(
          transformVideoTrackRef.current, rawFresh, 'reacquire', ctx?.log,
        );
        // A distinct transform output is hook-acquired too — adopt it now
        // so both the swap and the fallback path can release it.
        if (fresh && fresh !== rawFresh) ledger.adopt(fresh);
        // stopPrevious:false — the client would stop the old published
        // track unconditionally; the hook releases it through the ledger
        // instead, so an app-supplied track is left alone (it is dead or
        // absent here anyway — that is why we are re-acquiring).
        const swapped = client.replaceCameraTrack?.('video', fresh, { stopPrevious: false });
        if (swapped) {
          // The old published track is discarded by the swap — retire
          // the raw one and the non-raw one (each stopped only when
          // hook-owned), then record the new one.
          if (liveTrack) ledger.stop(liveTrack);
          stopPublishedTransformedTrack();
          publishedTransformedTrackRef.current =
            (fresh && fresh !== rawFresh) ? fresh : null;
          setIsCameraEnabled(true);
          refreshParticipants();
          return;
        }
        // Fallback: full re-publish. enableCamera() re-acquires and
        // re-transforms; release THIS attempt's stream and distinct
        // transformed track so an orphaned camera/effects pipeline
        // doesn't keep running.
        if (fresh && fresh !== rawFresh) ledger.stop(fresh);
        ledger.stopStream(stream);
        await enableCamera();
      } else {
        await disableCamera();
      }
    } finally {
      settingCameraRef.current = false;
    }
  }, [disableCamera, enableCamera, refreshParticipants, stopPublishedTransformedTrack, ledger, ctx]);

  /**
   * Publish a second video alongside the camera.
   *
   * With no argument this is the classic screen share: getDisplayMedia, with
   * the browser's own source picker and its user-gesture requirement, exactly
   * as before.
   *
   * Pass a track and that track is published in the screen slot instead. The
   * motivating case is a page capturing its OWN canvas — a whiteboard, a
   * chart, a game board — via `canvas.captureStream()`, which needs no
   * permission prompt because nothing of the user's screen is being read. The
   * caller already holds a legitimate track; forcing it through
   * getDisplayMedia would prompt for something we do not want and do not need.
   *
   * Everything downstream is identical either way: the track publishes under
   * the `<pid>:screen` sub-identity, so the SFU registers it as its own
   * producer, WHEP fans it out as its own target, and the recorder spawns it
   * as its own leg via the `:screen` fast path instead of holding it in the
   * pair-debounce window.
   *
   * @param {MediaStreamTrack} [track] Caller-supplied video track. When
   *   omitted, getDisplayMedia is used.
   */
  const startScreenShare = useCallback(async (track) => {
    const client = clientRef.current;
    if (!client || publishRevokedRef.current) return;

    // A caller-supplied track is wrapped in a stream purely so the teardown
    // path is shaped the same for both sources. Ownership differs: a
    // getDisplayMedia stream is hook-acquired and stopped by
    // `stopScreenShare` / leave; a caller-supplied track is the caller's to
    // stop — the hook only unpublishes it (and reacts to its 'ended').
    const supplied = track && typeof track === 'object' && 'kind' in track ? track : null;
    const screen = supplied
      ? new MediaStream([supplied])
      : ledger.adoptStream(await navigator.mediaDevices.getDisplayMedia({ video: true }));

    const videoTrack = supplied ?? screen.getVideoTracks()[0];
    if (!videoTrack) return;
    localScreenStreamRef.current = screen;
    videoTrack.addEventListener?.('ended', () => {
      // Browser-chrome "Stop sharing", or the caller stopping their own track.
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
  }, [refreshParticipants, ledger]);

  const stopScreenShare = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    client.unpublishScreenShare().catch(() => undefined);
    // Stops a getDisplayMedia share; leaves a caller-supplied track running.
    ledger.stopStream(localScreenStreamRef.current);
    localScreenStreamRef.current = null;
    setIsScreenSharing(false);
    refreshParticipants();
  }, [refreshParticipants, ledger]);

  const leave = useCallback(() => {
    if (leftRef.current) return;
    leftRef.current = true;
    const client = clientRef.current;
    if (client) {
      try { client.leave(); } catch { /* */ }
    }
    // Same teardown contract as the effect cleanup: stop everything the
    // hook acquired (raw stream, re-acquired cameras, transform output,
    // getDisplayMedia share) and nothing the app handed in.
    stopPublishedTransformedTrack();
    ledger.stopAll();
    setIsJoined(false);
    setIsScreenSharing(false);
    setIsCameraEnabled(false);
    setConnectionState('idle');
  }, [stopPublishedTransformedTrack, ledger]);

  /**
   * Drop a remote member's tile immediately, addressed by APPLICATION
   * user id (`dev-carol`) rather than by memberId.
   *
   * Call this from whatever signaling plane your app already trusts for
   * presence — it is almost always seconds-to-a-minute faster than the
   * SFU, which cannot distinguish "left" from "silent" until ICE consent
   * expires. See LvsClient.evictParticipantByUserId for the guarantees
   * (remote-only, idempotent, self-healing on rejoin).
   *
   * @param {string} userId application user id of the departed member
   * @returns {number} how many members were removed (0 = no match)
   */
  const evictMemberByUserId = useCallback((userId) => {
    const client = clientRef.current;
    if (!client || typeof client.evictParticipantByUserId !== 'function') return 0;
    let removed = [];
    try { removed = client.evictParticipantByUserId(userId) || []; } catch { return 0; }
    return removed.length;
  }, []);

  /**
   * Hot-swap the outgoing camera video track mid-call — the seam an app
   * uses to toggle effects (blur on/off, filter change) WITHOUT a full
   * WHIP renegotiation and WITHOUT re-running getUserMedia.
   *
   * Tries `client.replaceCameraTrack('video', track)` first (same
   * sender-level swap `setCameraEnabled` uses on re-acquire); when the
   * client can't (older build / no live sender), falls back to
   * unpublish + publish reusing the PROVIDED track — never re-acquires
   * capture. The previously-published non-raw track is retired: STOPPED
   * only when the hook acquired it (its own transform output), left
   * running when the app supplied it — an app-owned camera track swapped
   * out for an effects track stays alive for the swap back. The new
   * track is recorded in publishedTransformedTrackRef unless it IS a raw
   * localStreamRef track (effects switched off), which teardown already
   * owns. Tracks passed here are never stopped by the hook, on this
   * path or on leave — stop them yourself.
   *
   * @param {MediaStreamTrack} track  the new outgoing video track
   * @returns {Promise<boolean>} whether the swap took effect
   */
  // Simulcast layer preference for remote camera video (0.7.0, lvs-client
  // 0.5.0): a small tile asks for `{ spatialLayer: 0 }`, a large view for
  // `null` (the highest). Remembered so a client created later starts on
  // it; applied live — LVS switches the layer on each consumer, no
  // re-subscribe. Screen shares are never downscaled.
  const setPreferredVideoLayers = useCallback(async (layers) => {
    preferredVideoLayersRef.current = layers && typeof layers === 'object' ? { ...layers } : null;
    const client = clientRef.current;
    if (!client || typeof client.setPreferredVideoLayers !== 'function') return 0;
    try {
      return await client.setPreferredVideoLayers(preferredVideoLayersRef.current);
    } catch {
      return 0;
    }
  }, []);

  const replaceLocalVideoTrack = useCallback(async (track) => {
    const client = clientRef.current;
    if (!client || !track || !isJoined || leftRef.current || publishRevokedRef.current) return false;
    // Same as setCameraEnabled: swap on the publisher join is still
    // starting, not into the void (which fell through to a republish).
    await client.whenCameraIdle?.();
    if (leftRef.current) return false;
    // Already the published track (a re-render replaying the swap, or an
    // effects engine whose first output IS the camera that joined): nothing
    // to swap and nothing to republish. Its lifecycle bookkeeping was done
    // when it was published.
    if (client.localParticipant?.getTrack?.('video')?.mediaStreamTrack === track) return true;
    let swapped = false;
    // stopPrevious:false — effect pipelines swap canvas ↔ raw on the same
    // sender; the default stop-old-track semantics would END the raw
    // camera track on the canvas swap-in and the later revert would
    // publish a dead track (remote goes black). Lifecycle of a distinct
    // transformed track is handled below instead.
    try {
      swapped = Boolean(
        client.replaceCameraTrack?.('video', track, { stopPrevious: false }),
      );
    } catch { swapped = false; }
    if (!swapped) {
      // Fallback: full re-publish with the caller's track (no gUM).
      try {
        try { await client.unpublishCamera(); } catch { /* */ }
        const audio = localStreamRef.current?.getAudioTracks?.()[0];
        const pubOpts = { video: track };
        if (audio) pubOpts.audio = audio;
        await client.publishCamera(pubOpts);
        swapped = true;
      } catch (err) {
        ctx?.log?.(`replaceLocalVideoTrack fallback publish failed: ${err?.message ?? err}`, 'warn');
        return false;
      }
    }
    // Retire the old non-raw track (stopped only when hook-owned), then
    // record the new one — unless it is one of the raw gUM tracks, whose
    // lifecycle localStreamRef teardown already owns.
    _retirePublishedVideoTrack(
      ledger, publishedTransformedTrackRef, localStreamRef.current, track,
    );
    refreshParticipants();
    return true;
  }, [isJoined, refreshParticipants, ledger, ctx]);

  /**
   * Publish camera + microphone again after a grant (or after joining while
   * revoked). Acquires the media itself, through `transformVideoTrack` like
   * join. Never called by the hook on its own: a grant does not publish.
   * The WHIP asks the token provider for a fresh token first (lvs-client
   * passes `{ forceRefresh: true }` after a grant); with `refreshStageToken`
   * wired that is handled here.
   *
   * @param {{ media?: MediaStreamConstraints }} [opts]
   * @returns {Promise<boolean>} true when publishing; false when there is no
   *   session, publishing is still revoked, or LVS refused it as revoked.
   *   Rejects for any other failure (media or WHIP).
   */
  const startPublishing = useCallback(async (startOpts = {}) => {
    const client = clientRef.current;
    if (!client || leftRef.current || publishRevokedRef.current) return false;
    await client.whenCameraIdle?.();
    if (client.localParticipant?.getTrack?.('audio') || client.localParticipant?.getTrack?.('video')) return true;
    const acquired = await acquireLocalMedia(startOpts.media ?? media ?? DEFAULT_MEDIA);
    if (!acquired.stream) throw new Error(`getUserMedia failed: ${acquired.error}`);
    if (acquired.videoUnavailable) setVideoUnavailable(acquired.videoUnavailable);
    const stream = ledger.adoptStream(acquired.stream);
    if (clientRef.current !== client || leftRef.current) {
      ledger.stopStream(stream);
      return false;
    }
    const audio = stream.getAudioTracks()[0];
    const rawVideo = stream.getVideoTracks()[0];
    const video = _applyVideoTransform(transformVideoTrackRef.current, rawVideo, 'join', ctx?.log);
    // A distinct transform output is hook-acquired too.
    if (video && video !== rawVideo) ledger.adopt(video);
    const pubOpts = {};
    if (audio) pubOpts.audio = audio;
    if (video) pubOpts.video = video;
    try {
      await client.publishCamera(pubOpts);
    } catch (err) {
      ledger.stopStream(stream);
      if (video && video !== rawVideo) ledger.stop(video);
      if (isPublishRevokedError(err)) return false;
      throw err;
    }
    localStreamRef.current = stream;
    stopPublishedTransformedTrack();
    publishedTransformedTrackRef.current = (video && video !== rawVideo) ? video : null;
    setIsCameraEnabled(Boolean(video && video.readyState === 'live'));
    refreshParticipants();
    return true;
  }, [media, ledger, ctx, refreshParticipants, stopPublishedTransformedTrack]);

  // ── visibility recovery ──────────────────────────────────────────────
  // Browsers throttle backgrounded RTC streams and may decode-pause the
  // tab. When the tab returns to foreground, the W3C `unmute` event
  // SHOULD fire on each affected MediaStreamTrack and our per-track
  // bridge would re-build the members view automatically. In practice
  // that event fires unreliably across browser versions, so a tab that
  // sat hidden for >5s can end up with stale `muted: true` readings on
  // remote tracks and a black tile.
  //
  // Belt-and-suspenders: on visibilitychange→visible after a hidden
  // window of >=VISIBILITY_RECOVERY_THRESHOLD_MS, force two refreshes
  // (one immediate, one ~2s later). The first picks up any W3C events
  // that already fired during refocus; the second catches the slower
  // path where decode warmup completes after our first build.
  //
  // Unparks realtime-examples/e2e/tests/calls/backgrounded-tab.spec.ts:39
  // (`.fixme`). Per memory `gateway_hangout_overlay_shape`, this lives
  // in the hook (not HangoutOverlay) so all 3 gateway consumers
  // (HangoutOverlay, VideoCallPanel, HangoutDemoPage) inherit.
  const tabHiddenSinceRef = useRef(null);
  const recoveryDelayTimerRef = useRef(null);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return undefined;
    }
    const onVisChange = () => {
      const state = document.visibilityState;
      if (state === 'hidden') {
        tabHiddenSinceRef.current = Date.now();
        return;
      }
      if (state !== 'visible') return;
      const hiddenSince = tabHiddenSinceRef.current;
      tabHiddenSinceRef.current = null;
      if (!_shouldRecoverOnRefocus(hiddenSince, Date.now(), VISIBILITY_RECOVERY_THRESHOLD_MS)) {
        return;
      }
      // Immediate refresh — re-reads track .muted, re-runs buildMemberView.
      const fn = refreshParticipantsRef.current;
      if (typeof fn === 'function') {
        try { fn(); } catch { /* defensive */ }
      }
      // Delayed second nudge for the case where decode warmup or a
      // late W3C unmute lands after the first refresh.
      if (recoveryDelayTimerRef.current) clearTimeout(recoveryDelayTimerRef.current);
      recoveryDelayTimerRef.current = setTimeout(() => {
        recoveryDelayTimerRef.current = null;
        const f = refreshParticipantsRef.current;
        if (typeof f === 'function') {
          try { f(); } catch { /* */ }
        }
      }, VISIBILITY_RECOVERY_DELAYED_NUDGE_MS);
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
      if (recoveryDelayTimerRef.current) {
        clearTimeout(recoveryDelayTimerRef.current);
        recoveryDelayTimerRef.current = null;
      }
      tabHiddenSinceRef.current = null;
    };
  }, []);

  // ── debug seam for e2e harnesses ─────────────────────────────────────
  // Exposes `window.__hangoutDebug.stopLocalVideoTrack()` so a Playwright
  // spec can simulate the "browser stopped my track" scenario without
  // having to walk the DOM and reach into srcObject. Stops the currently-
  // published local video track; the next `setCameraEnabled(true)` then
  // hits the re-acquire path at line ~763 (readyState !== 'live') and
  // either replaceCameraTrack() or full re-publish.
  //
  // Unparks realtime-examples/e2e/tests/calls/
  // setCameraEnabled-stopped-track-recovery.spec.ts (`.fixme` at line 129).
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const stopLocalVideoTrack = () => _stopLocalVideoTrack(clientRef, localStreamRef);
    const prior = window.__hangoutDebug;
    window.__hangoutDebug = { ...(prior || {}), stopLocalVideoTrack };
    return () => {
      // Restore prior shape if it existed; otherwise clear our key so the
      // tab doesn't retain a dangling reference to this hook instance.
      const current = window.__hangoutDebug;
      if (!current) return;
      if (current.stopLocalVideoTrack !== stopLocalVideoTrack) return;
      if (prior) window.__hangoutDebug = prior;
      else delete window.__hangoutDebug;
    };
  }, []);

  const speakingIds = useMemo(() => speakingParticipantIds(speakers), [speakers]);

  return {
    // Canonical SessionMember[]. Carries memberId, userId, isSelf, isOwner,
    // tracks: SessionTrack[]. Replaced the legacy v0.1 `participants` field
    // in v0.3.0.
    members,
    isJoined,
    isScreenSharing,
    isCameraEnabled,
    error,
    /** Set when the call is up but the camera could not be opened. */
    videoUnavailable,
    connectionState,
    /**
     * The local publisher's transport quality tier. 'unknown' before the
     * first poll and after leaving.
     */
    connectionQuality: localConnectionQuality,
    /**
     * True when our own media has stopped leaving the machine while the
     * session is otherwise up. This is the signal a consumer should use to
     * decide whether to keep telling the user they are live — `isJoined`
     * means SIGNALLING joined and stays true through a dead uplink.
     */
    mediaStalled: localConnectionQuality === 'stalled',
    /**
     * participantId (SessionMember.participantId) of the server's dominant
     * speaker — the tile to feature — or null. Can be the local member.
     */
    dominantSpeakerId: speakers.dominantSpeakerId,
    /** participantId -> 0..1 level for members speaking right now; absent = silent. */
    audioLevels: speakers.audioLevels,
    /** participantIds speaking right now, loudest first. */
    speakingParticipantIds: speakingIds,
    /**
     * The channel's viewer count across the cluster (LVS
     * `viewer-count.changed`), or null before the server has announced one.
     */
    viewerCount: viewers.viewerCount,
    /** True when `viewerCount` was rounded (large audiences) or estimated. */
    viewerCountApproximate: viewers.approximate,
    /**
     * Whether the local participant may publish now: false while LVS has
     * publishing revoked (and for a subscriber token until a grant).
     */
    canPublish: publishState.canPublish && !publishState.publishRevoked,
    /** True while LVS has revoked the local participant's publishing; the call stays up as a viewer. */
    publishRevoked: publishState.publishRevoked,
    /** The moderator's reason for the revocation, when given. */
    publishRevokedReason: publishState.reason,
    startPublishing,
    toggleMute,
    toggleCamera,
    enableCamera,
    disableCamera,
    setCameraEnabled,
    startScreenShare,
    stopScreenShare,
    leave,
    evictMemberByUserId,
    replaceLocalVideoTrack,
    setPreferredVideoLayers,
  };
}
