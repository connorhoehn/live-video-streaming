# Changelog

## Unreleased (recordings + DVR hooks, refresh backoff) — breaking

Needs a minor bump (0.8.0): `useLiveCaptions` is removed and the two
recording hooks change shape.

- Publish control in `useLVSHangout` (additive): returns `canPublish`,
  `publishRevoked`, `publishRevokedReason` and `startPublishing({ media? })`;
  members gain `attributes` (the participant token's attributes) and
  `publishRevoked`. On a local revoke the hook stops the camera and
  microphone it acquired and stays joined as a viewer; `enableCamera`,
  `disableCamera`, `setCameraEnabled`, `startScreenShare` and
  `replaceLocalVideoTrack` do nothing while revoked; a join refused with
  `publish_revoked` joins as a viewer instead of failing. A grant does not
  publish; `startPublishing()` does, after the refresh the grant needs.
- `makeLazyRefreshGetAuthToken` honours `{ forceRefresh: true }` (lvs-client
  passes it on the first WHIP after a grant): refreshes whatever the token's
  remaining life or earlier failure, after any refresh in flight, and
  rejects on failure so the publish fails and is retried next time.
  Providers passed as `getAuthToken` receive the same argument and must
  return a token minted after the grant.
- **`useLVSParticipants`** (new, additive): ListParticipants pages
  (`participants`, `nextToken`, `loadMore`, `refetch`, `storeTruncated`),
  `getParticipant`, and `revokePublish` / `grantPublish` for an owner-level
  credential (`authToken` or `getAuthToken`). Exported with
  `reduceParticipantsState`, `createParticipantsClient`,
  `EMPTY_PARTICIPANTS_STATE`, `reducePublishState`, `isPublishRevokedError`,
  `EMPTY_PUBLISH_STATE`.
- All of the above needs the lvs-client release that adds
  `LvsParticipantsClient` and the publish-control events; against an older
  one the package still loads and the new fields stay at their defaults.
  The typings import the new lvs-client types.

- Viewer count (additive): `useLVSHangout` and `useLVSChat` return
  `viewerCount` (number, or null before the server announces one) and
  `viewerCountApproximate` (true for rounded large counts and HLS
  estimates), from lvs-client's `viewerCountChanged` (stage frame
  `viewer-count.changed`, chat EVENT `viewer-count:changed`). The chat
  reducer takes a `{ type: 'viewerCount', viewerCount, approximate }`
  action; `EMPTY_CHAT_STATE` gains both fields. Needs the lvs-client release
  that adds `viewerCountChanged`; against an older one both stay
  null / false.
- **`useLVSChat`** (new, additive): LVS chat over lvs-client's
  `LvsChatClient`. Options `{ token?, getAuthToken?, channelArn?, baseUrl?,
  enabled?, maxMessages?, clientOptions? }`; result `{ messages,
  pinnedMessage, connectionState, closeInfo, slowMode, cooldownUntil,
  error, userId, isModerator, sendMessage, deleteMessage, disconnectUser,
  pinMessage, unpinMessage, refreshSlowMode, reconnect, clearError }`. One
  socket per hook, also under StrictMode; unmount closes it. A token prop
  change does not reconnect a live socket. The store and reducer behind it
  are exported as `createChatSession`, `reduceChatState`,
  `EMPTY_CHAT_STATE`, `DEFAULT_MAX_MESSAGES`, `TOKEN_RECOVERABLE_OUTCOMES`.
  Needs the lvs-client release that adds `LvsChatClient`; the peer range
  should move to it when both are versioned. With that release the chat
  token travels as a WebSocket subprotocol by default, so the hook works in
  browsers without the server's legacy `?token=` flag, and a pod drain shows
  as `reconnecting` then `connected` (no `error`, no `closeInfo`).
- `useLVSHangout`: with the lvs-client release that honours the stage
  socket's close codes, a kick (4410, `LVS_KICKED`) or a refused subscribe
  (4403, `LVS_STAGE_FORBIDDEN`) sets `error` and `connectionState: 'failed'`
  instead of reconnecting forever; neither is treated as rejoinable. A final
  4401 stays `LVS_AUTH_REJECTED` (rejoinable with a fresh token).

- **Removed `useLiveCaptions`** (and its `CaptionLine` /
  `UseLiveCaptionsOptions` types). It was a no-op; captions are relayed by
  the gateway, not LVS, so this package has nothing to implement it with.
  Use realtime-modules' `useLiveCaptions`. Nothing in live-video-streaming,
  websocket-gateway, realtime-modules, platform-api or realtime-examples
  imported it from here.
- **`useLVSRecordings` is real**: lists `GET /api/channels/:arn/recordings`.
  Options `{ channelArn, baseUrl?, authToken? }`, result
  `{ recordings, isLoading, error, refetch }` — the realtime-modules shape
  (the stub's `loading` / `refresh` are gone).
- **`useLVSHlsPlayer` is real**: composes the LVS DVR playlist URL
  (`/api/channels/:arn/dvr/playlist.m3u8?from&to[&token]`). Options
  `{ channelArn, fromIso, toIso, playbackToken?, baseUrl? }`, result
  `{ playlistUrl, tokenExpiresInSec, ready }` — the realtime-modules shape
  (the stub took `{ src }` and returned `videoRef` / `state`).
- `useLVSHangout` returns the server-side speaker state: `dominantSpeakerId`
  (the `participantId` of the member to feature, or null), `audioLevels`
  (`participantId` -> 0..1 for members speaking now) and
  `speakingParticipantIds` (loudest first). Fed by lvs-client's
  `activeSpeakerChanged` / `audioLevels` events; stays empty against an
  older lvs-client or LVS. The reducer behind it is exported as
  `reduceSpeakerState`, `speakingParticipantIds`, `EMPTY_SPEAKER_STATE`.
  Additive.
- `refreshStageToken` failures no longer retry on every SDK request. A
  404 / 409 / 410 status on the error (LVS refresh-token's unknown
  participant / role mismatch / session ended) stops refreshing for that
  token until a new `stageToken` arrives; other failures back off 5 s,
  doubling to 60 s. The stale token is still served meanwhile.

## 0.7.0 — 2026-09-28 (simulcast layer preference)

- `setPreferredVideoLayers(layers | null)` on the hook (and the shared
  session): the simulcast layer remote camera video arrives in — e.g.
  `{ spatialLayer: 0 }` while the call is drawn as thumbnails, `null` (the
  highest) in a large view. Applied live through lvs-client 0.5.0 (no
  re-subscribe) and remembered for a client created later. The camera
  publishes simulcast by default from lvs-client 0.5.0.

## 0.6.5 — 2026-09-28 (an SFU outage is rejoinable)

- lvs-client 0.4.6's `LVS_UNREACHABLE` (the SFU stayed unreachable past the
  client's outage grace) is kept out of `error` like `LVS_AUTH_REJECTED`:
  `connectionState` goes `'reconnecting'` during the outage and `'failed'`
  after it, which is what apps render as Lost the call + Rejoin. Before,
  the stage socket's refused reconnects reached `error` and apps ended the
  call about 1 s into any SFU outage.

## 0.6.4 — 2026-09-28 (a refused re-subscribe is not a fatal error)

`useLVSHangout` no longer copies lvs-client's `LVS_AUTH_REJECTED` error
into `error`. Apps treat `error` as fatal and end the call on it (the
realtime-examples overlay does), which hid the Rejoin surface that
`connectionState: 'failed'` alone brings up. The message goes to
`ctx.log` instead.

## 0.6.3 — 2026-09-28 (a refused re-subscribe surfaces as a failed call)

With lvs-client 0.4.5. `useLVSHangout` maps the client's new `'failed'`
state to `connectionState: 'failed'` (and the client's `LVS_AUTH_REJECTED`
error to `error`), so an app shows its error/Rejoin surface when LVS
refuses the participant token mid-call instead of a dark tile.

## 0.6.2 — 2026-09-25 (act on the publisher join is still starting)

Fix, with lvs-client 0.4.4 (publish / unpublish serialized there).

- **`setCameraEnabled` awaits `client.whenCameraIdle()`** before reading
  the local video track. Called right after join (the calls surface does
  it ~15 ms later) it found no track yet, re-acquired the camera and fell
  through to `enableCamera()` — unpublish + republish on top of the join
  publisher. Now it sees the join publisher's live track and just unmutes.
- **`replaceLocalVideoTrack` awaits the same**, so an effects output swaps
  into the join publisher instead of falling back to a republish, and
  returns `true` without doing anything when the track is already the
  published one.
- Peer dependency `@connorhoehn/lvs-client` is now `^0.4.4`.

## 0.6.1 — 2026-09-25 (stop only the tracks the hook acquired)

Fix. The hook now stops a local MediaStreamTrack ONLY when it acquired
that track itself; tracks the app hands in are the app's to stop.

- **Bug:** `replaceLocalVideoTrack` treated every non-raw published
  track as a transformed track it owned and stopped it on the next swap.
  An app that re-acquired its own camera after join, published it via
  `replaceLocalVideoTrack`, then swapped in a canvas/effects track had
  that camera track stopped by the hook — dead camera, effects black
  (seen in document calls; consumers had to clone the track they passed
  in to survive it).
- **Fix:** an ownership ledger (`_createTrackLedger`, exported for
  tests) records every track the hook acquires — the join gUM stream,
  enableCamera / setCameraEnabled re-acquisitions, its own
  `transformVideoTrack` output, `getDisplayMedia` shares — and every
  stop in the hook goes through it (`replaceLocalVideoTrack`,
  `enableCamera`, `setCameraEnabled`, `stopScreenShare`, `leave()`,
  unmount cleanup). Hook-acquired tracks are still released on
  replace/leave exactly as before; app-supplied tracks are only
  unpublished.
- **Behavior change, same rule:** `startScreenShare(track)` with a
  caller-supplied track — `stopScreenShare` / `leave` now unpublish it
  but no longer call `stop()` on it. Stop your own canvas track.
- `setCameraEnabled` re-acquire passes `stopPrevious:false` to
  `replaceCameraTrack` and releases the previous track through the
  ledger instead. Its re-publish fallback now also releases the
  stream it just opened (previously leaked until leave).
- Leave/unmount now sweep every hook-acquired track, including cameras
  re-acquired by `enableCamera` / `setCameraEnabled` that were never
  in `localStreamRef` (previously left running).
- Tests: `test/trackOwnership.test.js` — LVS-acquired track replaced →
  stopped; caller track replaced → not stopped; leave → only LVS-owned
  tracks stopped.

## 0.6.0 — 2026-08-25 (camera-video transform seam)

First-class hook-in for camera effects (filters, background blur) on the
outgoing video — LVS-native, no shims. Screen share (getDisplayMedia) is
never transformed. Minor bump: additive public API.

- **`transformVideoTrack` option on `useLVSHangout`** —
  `(track, { reason: 'join' | 'enable-camera' | 'reacquire' }) =>
  MediaStreamTrack`. Applied to the camera video track right before
  publish/replace at all three acquisition sites. Failure policy (see
  `_applyVideoTransform`): a throw logs a warn and publishes the RAW
  track — an effects failure never breaks a call; falsy/non-track
  returns also fall back to raw. The raw gUM stream stays owned by the
  hook (teardown stops it, camera LED goes off); a distinct transformed
  track is stopped on the same teardown/replacement paths. Read through
  a ref — changing the callback's identity never re-joins the call.
  Reaches `LVSHangoutSessionProvider` consumers unchanged (opts are
  forwarded verbatim).
- **`replaceLocalVideoTrack(track): Promise<boolean>`** on the hook
  result — hot-swap the outgoing camera video mid-call (toggle effects
  on/off) via sender-level `replaceCameraTrack`, falling back to
  unpublish + publish reusing the PROVIDED track (never re-acquires
  getUserMedia). Returns false when there is no client or the call
  isn't joined.
- Exported pure helper `_applyVideoTransform(transform, track, reason,
  log)` + unit suite (`test/applyVideoTransform.test.js`).
- `_stopLocalVideoTrack` unchanged — when a transform is active the
  published track it targets IS the transformed track, and its
  stream-ref fallback still covers the raw camera track.

## 0.5.0 — 2026-06-10 (session-sharing API, drop-in parity)

New API surface mirroring the session-sharing symbols realtime-modules
added to `client/video` after v0.11.1 — restores 58/58 on the drop-in
compat test (`test/compat.test.js`).

- **`LVSHangoutSessionProvider`** — mounts `useLVSHangout(opts)` ONCE at
  its boundary and shares the result via context, so multiple downstream
  consumers reuse the same call session: one stage-WS subscription, one
  set of WHEP PCs, one camera stream. Props:
  `{ opts: UseLVSHangoutOptions, children? }`
  (`LVSHangoutSessionProviderProps`). Re-key the session by passing a
  React `key` derived from the identity tuple.
- **`useLVSHangoutShared()`** — reads the shared `UseLVSHangoutResult`
  from context. **Throws** when called outside the provider (matches
  realtime-modules; no silent fallback) — a consumer needing its own
  session should call `useLVSHangout()` directly.
- **`LVSHangoutSessionContext`** — the raw context, exposed for advanced
  consumers (custom providers, tests).

Implemented over lvs-react's own `useLVSHangout` — no realtime-modules
import. Minor bump: additive public API.

## 0.4.2 — 2026-06-10 (publishable to GitHub Packages, A4-prep)

No runtime behavior changes.

- Removed `private: true`; added `publishConfig.registry:
  https://npm.pkg.github.com` — the package can now be published to
  GitHub Packages.
- `@connorhoehn/lvs-client` moved from a `file:../lvs-client`
  dependency to a **peerDependency** (`^0.4.2`); the `file:` pin is
  retained as a devDependency for in-repo tests. Consuming apps
  provide the client SDK (gateway already pins it directly), keeping
  a single copy in the bundle and keeping the Tilt `file:` workflow
  registry-free.
- README/description no longer claim the package is local-only.

## Unreleased — visibility-recovery refresh on tab refocus

`useLVSHangout` now installs a `visibilitychange` listener that schedules
a `refreshParticipants()` (immediate + delayed nudge ~2s later) when the
tab returns to foreground after being hidden for at least 5s. The
refresh re-runs `buildMemberView`, which re-reads `.muted` on each
remote LvsTrack and lets consumer tiles re-render away from a stale
`muted: true` state.

Why: browsers throttle backgrounded RTC streams and fire W3C `unmute`
unreliably on refocus. The per-track mute bridge (v0.4.1) covers the
event-driven path; this hook covers the event-missed path. Belt-and-
suspenders.

Threshold is exported (`VISIBILITY_RECOVERY_THRESHOLD_MS = 5_000`,
`VISIBILITY_RECOVERY_DELAYED_NUDGE_MS = 2_000`) so consumers can read
them or override via a future opt. Sub-threshold Alt-Tab flicker is a
no-op; clock-skew (now < hiddenSince) is rejected; non-finite numbers
are rejected.

Decision policy isolated as exported `_shouldRecoverOnRefocus(...)` —
11/11 boundary + defensive tests green.

Unparks `../../realtime-examples/e2e/tests/calls/backgrounded-tab.spec.ts:39`
(`.fixme`). The spec backgrounds for 30s, expects recovery within 10s
of refocus. Our immediate refresh + 2s nudge both land inside that
window.

Lives in the hook so all three gateway consumers (HangoutOverlay,
VideoCallPanel, HangoutDemoPage) inherit it without per-consumer
wiring.

## Unreleased — debug seam: window.__hangoutDebug.stopLocalVideoTrack()

`useLVSHangout` now exposes a `window.__hangoutDebug.stopLocalVideoTrack()`
function so Playwright specs can simulate the "browser stopped my track"
scenario without DOM-walking and reaching into `srcObject`. Stops the
currently-published local video track if present (the published track
shares MediaStreamTrack identity with the local `<video>`'s srcObject,
so a pixel-variance assertion observes the stop), falling back to the
gUM stream-ref tracks for the cold-start race where gUM resolved before
`client.publishCamera()` wired the track into `localParticipant`.

Returns `true` iff at least one live track was successfully stopped.
SSR-safe (no-op when `typeof window === 'undefined'`). Cleanup on hook
unmount restores any prior `window.__hangoutDebug` shape.

Unparks the regression that motivated this:
`../../realtime-examples/e2e/tests/calls/setCameraEnabled-stopped-track-recovery.spec.ts:129`
(`.fixme`). With the seam wired, after stopping the track and re-toggling
the camera, `setCameraEnabled(on=true)` hits the re-acquire branch at
`useLVSHangout.js:763` (readyState !== 'live') and either
`replaceCameraTrack()` or full re-publish runs. The spec asserts the
local PiP exposes a NEW MediaStreamTrack id within 5s.

Pure helper `_stopLocalVideoTrack(clientRef, localStreamRef)` is exported
for unit testing — 10/10 tests green
(`test/stopLocalVideoTrack.test.js`).

## 0.4.1 — 2026-06-03 (W3C track-event bridge → members refresh)

Companion to `@connorhoehn/lvs-client@0.4.1`. `useLVSHangout` now
subscribes to each LvsTrack's `mute` / `unmute` / `ended` events at the
time the track first appears in a participant's track list, and re-runs
`refreshParticipants()` on every fire. The result: when a remote video
producer un-mutes in the decoder pipeline (the browser flips
`MediaStreamTrack.muted` from true → false), the `members` state's
`SessionTrack.muted` field updates and consumer tiles re-render and
swap from Avatar → live `<video>` automatically.

Why this exists: the React `members` array is a snapshot of the
LvsParticipant graph. lvs-client v0.4.1 bridges W3C mute/unmute into
`LvsTrack._muted`, but the hook still has to drive a re-render — React
won't observe `_muted` mutating on a track held by a stable array
reference. The new bridge listens, debounces (microtask), and re-emits.

Changes:

- **Per-track subscriptions** — `reconcileTrackSubs` attaches `mute` /
  `unmute` / `ended` listeners to every LvsTrack seen during
  `refreshParticipants`, and detaches listeners on tracks that have
  disappeared (unpublish, replaceTrack, participant left). Stored on
  `trackSubsRef.current` as `Map<LvsTrack, unsubscribeFn>`.
- **Microtask coalescing** — a burst of mute/unmute events (typical
  during a renegotiation) coalesces into a single re-render via
  `scheduleRefresh`. Re-entrancy guarded with `refreshingRef` so a
  synchronous emit during reconciliation can't recurse.
- **Cleanup** — main lifecycle effect's teardown invokes every per-
  track unsubscribe before `client.destroy()`. No dangling listeners on
  long-lived MediaStreamTrack objects.

Backward-compatible. Consumers that already read `members[i].tracks[k].muted`
get the fix transparently. Consumers that gate UI on
`MediaStreamTrack.muted` directly (e.g. ui-components
`streamHasUsableVideo`) continue to work — both paths now reflect
decoder truth.

## 0.2.0 — 2026-06-02 (Wave 6 — SessionMember / SessionTrack)

Additive surface. **Drop-in compatible with v0.1 — every v0.1 field
remains on the same return shape.**

- `useLVSHangout` now returns a `members: SessionMember[]` field
  alongside the legacy `participants: HangoutParticipant[]`. Both views
  derive from the same underlying LvsParticipant snapshots — `members`
  carries memberId / userId / isSelf / isOwner / tracks: SessionTrack[]
  plus the same streams / screenStream / displayName / connectionQuality
  fields. Consumers migrate field-by-field; Wave 7 / v0.3 retires
  `participants`.
- New exported types: `SessionMember`, `SessionTrack`, `LvsTrackKind`,
  `LvsConnectionQuality` (re-exports from lvs-client's type surface so
  consumers don't need to depend on both packages for TS).
- Wave 5 server emits `member.owner.changed` over the stage-WS bus when
  the SETNX cross-tab owner lock is claimed. lvs-react's `useLVSHangout`
  now listens for it via lvs-client's generic `message` event:
  - For the local member: folds the server's owner verdict into the
    `isOwner` field of the SessionMember view.
  - For remote members: caches the (wirePid → memberId / userId /
    isOwner) mapping so the consumer's same-user-cross-tab dedup can
    rely on server truth instead of client-side guessing.
- Requires `@connorhoehn/lvs-client@^0.3.0` for the new `LvsClient.memberId`
  + `LvsClient.userId` accessors.

### Migration

```tsx
// Before (v0.1)
const { participants } = useLVSHangout({ stageToken, participantId, userId });
participants.forEach((p) => render(p.participantId, p.streams));

// After (v0.2 — both fields available)
const { members } = useLVSHangout({ stageToken, participantId, userId });
members
  .filter((m) => !m.isSelf || m.isOwner)        // server-arbitrated dedup
  .forEach((m) => render(m.memberId, m.streams));
```

`selfSiblingPids` can be deleted in the consumer. The `:screen` suffix
convention is gone too — screen tracks are `kind: 'screen'` in
`member.tracks[]` alongside camera tracks of the same memberId.

### Reversibility

Pin back to v0.1.x. The Wave-5 server still emits the legacy
`participant.left` / `producer.added` etc. — the `members` view never
becomes load-bearing for clients that don't read it.

## 0.1.0 — 2026-06-02 (Wave 1+2 — local file: pin, no npm)

Initial release. Drop-in replacement for `@connorhoehn/realtime-modules/client/video`. **Local-only**
— consumed via `"@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"` from
sibling repos (matches the existing `web-broadcast-shim` pin pattern). No npm publish.

- `LVSProvider` + `useLVSContext` + `useSafeLVSContext` + `resolveLVSConfig`.
- `useLVSHangout` — composite hook wrapping `@connorhoehn/lvs-client` `LvsClient`. Closes 9 gaps
  identified during the contract audit: aggregate `connectionState`, `screenStream` MediaStream
  wrapper, `firstSeenAt`/`subscriberMs` fields, `setCameraEnabled` with `replaceTrack` survival,
  per-subscriber `'waiting-for-producer'` state, exp-backoff stage-WS reconnect, JWT expiry
  preemption, StrictMode epoch tagging.
- `useLVSPublisher`, `useLVSSubscriber` — light-touch parity (no current direct consumers).
- `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions` — stubs that throw on call.
- Transport re-exports — proxied to `lvs-client` helpers.

Drop-in-compatibility verification test ships with the package (`test/compat.test.js`).

### Migration path for `realtime-modules-v0.11.1` consumers

1. Add the `file:` dep alongside the existing `realtime-modules` pin.
2. Add `VITE_VIDEO_PROVIDER=lvs-react|realtime-modules` env flag in `vite.config.ts`.
3. Vite-alias `@connorhoehn/realtime-modules/client/video` → `@connorhoehn/lvs-react` when flag is set.
4. Default OFF for safety. Flip ON for dev/preview; soak 1 week; flip ON in prod.

The `realtime-modules-v0.11.1` pin stays installed — gateway uses other subpaths (chat, cursor,
reactions, presence, etc.). Only the `/client/video` subpath swaps in this phase.
