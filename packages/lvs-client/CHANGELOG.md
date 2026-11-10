# Changelog

## Unreleased (draining pods, token-bound publish identity)

Not yet versioned; additive except where noted. A minor bump (0.6.0) fits
the publish-identity change.

- Participants and publish control (additive). `LvsParticipantsClient({
  endpoint, channelArn, token | getAuthToken })`: `listParticipants({
  filterByState, filterByUserId, filterByPublished, maxResults, nextToken })`
  (always a page, `{ participants, nextToken, storeTruncated }`),
  `getParticipant(id)`, `revokePublish(id, { reason })`, `grantPublish(id,
  { reason })` and `createParticipantToken({ role, participantId,
  displayName, attributes, ttlSeconds })`; `LvsClient` has the first four
  with its own credential. Refusals reject with `LvsRequestError` (typed
  `code` from the status, `status`, `serverError`); arguments the server
  would refuse reject locally with `LVS_INVALID_ARGUMENT`. Also exported:
  `PARTICIPANTS_MAX_PAGE_SIZE`, `PUBLISH_REASON_MAX_LENGTH`.
- Token attributes: `validateParticipantAttributes()` /
  `PARTICIPANT_ATTRIBUTE_LIMITS` apply the server's bounds (1024 UTF-8
  bytes, 128-byte keys, 64 entries, string values) and throw
  `LvsAttributesError` (`code: 'LVS_INVALID_ATTRIBUTES'`, `reason`). Remote participants carry the publisher's token attributes from
  `producer.added` and the `subscribed` snapshot (which `StageDiscovery` used
  to drop); attributes arriving on a later producer merge in and emit
  `participantUpdated`.
- Publish control on `LvsClient`: events `publishRevoked` / `publishGranted`
  (`{ participantId, userId, reason, participant, isLocal, source }`) from
  the stage frames `participant.publish-revoked` / `-granted` (also named
  `StageDiscovery` events now), `canPublish` / `publishRevoked` getters and
  `LvsParticipant.publishRevoked`. A local revoke releases the camera and
  screen publishers without a WHIP DELETE and keeps the session up; nothing
  republishes. A WHIP refused with `403 publish_revoked` rejects with
  `code: 'LVS_PUBLISH_REVOKED'`, `final: true`, is not retried and is not
  emitted as `error` (behaviour change: it used to be an `error`). After a
  local grant the first WHIP calls `getAuthToken({ forceRefresh: true,
  reason: 'publish-granted' })` (`getAuthToken` may now receive an argument);
  a provider must return a token minted after the grant.
- WHIP refusals carry `status`, the server's `reason` and `serverError`.
  `WhipPublisher.stop({ notifyServer: false })` skips the DELETE.
- SDK version: WHIP sends `X-LVS-SDK-Version: lvs-client/<VERSION>` and the
  stage socket URL carries `?sdkVersion=` (the participant's `sdkVersion` on
  LVS). New exports `SDK_VERSION`, `SDK_VERSION_HEADER`; `VERSION` now lives
  in `src/version.js`. The WHIP header adds a CORS preflight header, which
  LVS's `cors()` allows (it reflects requested headers).
- Chat client: `LvsChatClient` for LVS chat (`WS /api/channels/:arn/chat/socket`,
  IVS Chat frames). Chat token from `token` or `getAuthToken()` (called
  before every connect and reconnect), sent by default as a WebSocket
  subprotocol (`lvs.chat.v1` plus `lvs.bearer.<token>`; the server echoes
  only `lvs.chat.v1`) in browsers and Node alike; `tokenTransport: 'header'`
  (Authorization: Bearer) and `'query'` (`?token=`, needs the server's
  LVS_LEGACY_QUERY_TOKEN_ENABLED) are explicit options. `sendMessage(content, { attributes })` resolves with
  the delivered message; `deleteMessage`, `disconnectUser`, `pinMessage`,
  `unpinMessage`, `refreshSlowMode`. Events `message` (history de-duplicated
  on id), `messageDeleted`, `userDisconnected`, `pinned`, `unpinned`,
  `event`, `slowModeChanged`, `serverError`, `stateChanged`, `connected`,
  `reconnecting`, `closed`. Close codes map to outcomes: 4001 `kicked`,
  4003 `banned`, 4029 `replaced` and 401 / 403 upgrades are final; other
  closes reconnect with exponential backoff and jitter. A draining pod's
  `server:going-away` EVENT (event `goingAway`) and its 1001 close are a
  planned move (outcome `going_away`): the client leaves after the server's
  RetryAfterMs plus jitter and reconnects at once, not on the backoff. The server's limits
  (content, attributes, reasons, ids, frame size) are checked before
  sending (`LvsChatLimitError`); server refusals reject with
  `LvsChatError` carrying a typed `code` and `retryAfterMs`. Also exported:
  `LvsChatError`, `LvsChatLimitError`, `CHAT_LIMIT_DEFAULTS`,
  `CHAT_CLOSE_CODES` (with `GOING_AWAY: 1001`), `CHAT_SUBPROTOCOL`,
  `CHAT_TOKEN_SUBPROTOCOL_PREFIX`, `CHAT_EVENT_GOING_AWAY`,
  `validateChatMessage`, `classifyChatClose`,
  `chatBackoffDelayMs`, `chatCodePointLength`.

- Stage socket close codes are honoured (behaviour change): 4403 (token for
  another channel, or a kicked participant, on subscribe) and 4410 (kicked
  while connected) no longer reconnect. `StageDiscovery` emits `terminated`
  `{ outcome: 'forbidden' | 'kicked' | 'unauthorized', code, reason }` and
  stops; `LvsClient` re-emits it as `stageClosed`, then (once connected) an
  `error` with `code` `LVS_KICKED` / `LVS_STAGE_FORBIDDEN` and
  connectionState `failed`; during connect() the rejected connect() carries
  that error. 4401 is retried once with a token from `getAuthToken`; a
  second 4401, or any 4401 without `getAuthToken`, ends the session as
  `unauthorized` (`LVS_AUTH_REJECTED`). New export `STAGE_CLOSE_CODES`.

- Channel viewer count (additive). The stage socket's `viewer-count.changed`
  frame (`{ viewerCount, approximate }`, sent on change, at most about once
  per two seconds per channel, and once after subscribing) becomes the
  `LvsClient` event `viewerCountChanged`
  `{ viewerCount, approximate, channelArn, occurredAt }` and the getters
  `viewerCount` (null until the first frame) and `viewerCountApproximate`;
  `StageDiscovery` emits it as `viewer-count.changed`. `LvsChatClient` reads
  the chat EVENT `viewer-count:changed` (Attributes `ViewerCount`,
  `Approximate`, strings) into the same event and getters; the generic
  `event` still fires for it. New export `CHAT_EVENT_VIEWER_COUNT`.
  Malformed counts are ignored and repeats emit nothing. `approximate` is
  true when the server rounded a large count or it includes HLS viewers,
  which are estimated.
- Timed metadata for WebRTC viewers (LVS `timed.metadata` stage frame, the
  IVS PutMetadata equivalent). New client event `timedMetadata`
  `{ id, payload, startDate, channelArn }`; `payload` is the raw string (HLS
  viewers get it percent-encoded in an EXT-X-DATERANGE with the same `id`).
- Server-side active speaker (LVS `active-speaker.changed` and batched
  `audio.level` stage frames). New client events `activeSpeakerChanged`
  `{ participant, participantId }` and `audioLevels` `{ levels }`, and
  getters `activeSpeaker` / `activeSpeakerId`. A batched `audio.level`
  updates every participant's `audioLevel` (0 when absent, including the
  local participant) and emits `audioLevelChanged` for each change; after
  the first one, per-subscription getStats() sampling stops writing
  `audioLevel`. The older per-participant `audio.level` frame still works.
- `server.going-away` (LVS pod drain): the stage socket moves to another pod
  after the frame's `retryAfterMs` plus jitter (up to half again, at least
  250 ms; hint capped at 30 s) — no `'reconnecting'`, no `error`. New client
  event `serverGoingAway` `{ reason, reconnect, retryAfterMs, reconnectInMs }`.
  A failed replacement socket is reported as a normal outage. Media
  transports on the draining pod are not moved; they end with the pod.
- WHIP identity comes from the token. LVS now 403s a participant-token WHIP
  whose `memberId`/`participantId` is not the token's `mid`/`participantId`
  claim. The camera and screen publishes used `options.participantId` when
  set, so an override that differed from the token was refused; they now
  use the token's claims (`mid`, else `participantId`). The override still
  names the local participant. Tokens with neither claim (stream keys) are
  unchanged.
- Typings: the quality-monitor exports (`ConnectionQualityMonitor`,
  `computeQualityTier`, `extractQualityStats`) are declared, plus
  `goingAwayDelayMs`, `LvsServerGoingAwayEvent`, the `participantUpdated`,
  `message` and `serverGoingAway` client events, `LvsTrack.serverMuted` /
  `inboundStream`, `WhipPublisherOptions.memberId`, `WhepSubscriber.onTrack`
  / `failureStatus`. `test/exports-match-typings.test.js` fails when a
  runtime export and the `.d.ts` disagree.
- `VERSION` read `0.5.0` in the 0.5.1 package; it now matches package.json
  and a test keeps it there.

## 0.5.1 — 2026-09-30 (a peer who leaves mid-subscribe is not a session error)

Fix. `_handleProducerAdded` starts a WHEP subscribe, but the POST only goes
out after ICE gathering, which can take its full 4 s timeout headless. A peer
who closed their tab inside that window was gone when it landed, LVS answered
409, and the rejection was emitted as a client `error`. Apps treat `error` as
fatal: in realtime-examples a three-person group call ended for both
survivors about 4 s after the third tab was killed (e2e
hangout/no-ghost-tiles, audit A10).

- A subscribe that fails with 409, or whose target has no live producers
  left by the time it fails, is not emitted. The leg stays `failed`, so the
  next `producer.added` for that peer retries it. Any other subscribe
  failure is still an `error`.

## 0.5.0 — 2026-09-28 (camera simulcast; subscribers pick the layer their tile needs)

Feature. Every publisher sent one full-resolution encoding, so a 176×88 tile
decoded the same 640×480 (or 720p) stream as a fullscreen view (realtime-
examples chat call shelf audit, B5). LVS already ingested rid simulcast and
honoured `Prefer-Layer`; nothing on the client used them.

- `WhipPublisher` `simulcast` option: the video track goes out as one
  sendonly transceiver with `sendEncodings`. `DEFAULT_SIMULCAST_ENCODINGS`
  (exported) is ¼ / ½ / full resolution as rids q / h / f, lowest first,
  capped at 150 kbps / 500 kbps / 1.5 Mbps, each `scalabilityMode: 'L1T1'`.
  `simulcastEncodingsFor(w, h)` fits it to the capture the way Chrome will
  send it — 3 layers from 960×540, 2 (h / f) from 480×270, none below — so
  full resolution is always the top layer (offered q/h/f, a 640×480 camera
  sent only 160×120 and 320×240: Chrome drops the TOP encoding). One
  temporal layer because LVS reads no scalability mode from the SDP: with
  Chrome's default three it forwarded a quarter of the frames. Audio stays
  a plain track.
- `LvsClient` publishes the camera with simulcast by default
  (`simulcast: false` opts out; an array gives the encodings). Screen shares
  stay one full-resolution encoding.
- `WhepSubscriber` `preferLayer` → `Prefer-Layer` on the POST (and on a
  recovery re-POST); `setPreferredLayers(layers)` changes the layer on the
  live subscription (`POST <resource>/layers`, LVS 2026-09-28) — no
  re-subscribe.
- `LvsClient.setPreferredVideoLayers(layers | null)` applies a preference to
  every live camera subscription and to later ones (never screen shares);
  `null` asks for the highest. `preferredVideoLayers` sets it up front.
- Needs an LVS that echoes `a=rid … recv` / `a=simulcast:recv` in the WHIP
  answer; against an older one the browser falls back to one encoding.

## 0.4.6 — 2026-09-28 (an SFU outage is reconnecting, then a rejoinable failure — never a fatal error)

Fix. When the SFU went away mid-call (restart, crash, SIGTERM), the stage
socket's reconnect attempts were refused and every refusal was emitted as a
client `error`. Apps treat `error` as fatal and end the call on it: in the
realtime-examples chat shelf both sides hung up about 1 s after the SFU died
and the other side logged "last peer hung up" (chat call shelf audit, A14).

- `StageDiscovery`: after the first `subscribed` ack, a dropped socket emits
  `transport` `'down'`, the re-subscribe that ends the outage emits `'up'`,
  and the refused reconnects (or a failing token refresh) in between emit no
  `error`; a failing token refresh keeps retrying. A close before the ack now
  rejects `start()` instead of leaving it pending.
- `LvsClient`: the stage socket being down, or the camera publisher's
  transport going `disconnected`/`failed`, is an outage — `connectionState`
  reads `'reconnecting'` while it lasts and returns to `'connected'` when both
  are back. An outage longer than `outageGraceMs` (default 10 s) fails the
  client with an `error` whose `code` is `'LVS_UNREACHABLE'`: rejoinable, as a
  restarted SFU has forgotten every producer and transport.

## 0.4.5 — 2026-09-28 (a refused re-subscribe fails the call instead of going dark)

Fix. When a WHEP leg's ICE recovery ladder ended with the re-POST refused
(401/403 — LVS no longer accepts the participant token), the leg was
dropped from the recovering set and the aggregate `connectionState` went
back to `'connected'`: that person's tile stayed black with nothing on
screen saying why (realtime-examples chat call shelf audit, row B8).

- `WhepSubscriber` records the failed re-POST's HTTP status on
  `failureStatus`; `start()` errors carry `status`.
- A leg failing with 401/403 moves the client to the new `'failed'`
  state and emits an `error` with `status` and `code: 'LVS_AUTH_REJECTED'`.
  Other leg failures (e.g. the publisher left mid-recovery) keep the old
  behaviour. `leave()` works from `'failed'`.
- `LvsConnectionState` in the typings gains `'reconnecting'` and `'failed'`.

## 0.4.4 — 2026-09-25 (publish / unpublish are serialized; no second publisher)

Fix. `_cameraPublisher` / `_screenPublisher` were only assigned once WHIP
negotiation finished, so an `unpublishCamera()` + `publishCamera()` issued
while a publish was still starting found nothing to stop and started a
second publisher: two camera producers, the first never closed and never
reached by `replaceCameraTrack`, so subscribers were stuck on whichever
they picked and effects swaps looked ignored. Seen from document calls
(realtime-examples, 2026-09-25) where the camera-state sync and the
effects-output swap both fire on join and race each other.

- **Publish / unpublish run one at a time per lane** (camera, screen).
  An op issued during an in-flight publish waits for it, then acts on it.
  A rejected op never blocks the lane; each caller sees its own result.
- **`publishCamera()` with the tracks already published is a no-op** and
  returns the live `LvsTrack`s (a re-render or a second join-time caller
  replaying the publish). Different tracks still throw — unpublish first.
- **A failed `WhipPublisher.start()` now closes its RTCPeerConnection**
  (it was dropped open on every failed publish, camera and screen).
- **New `whenCameraIdle()`**: resolves once every camera op issued so far
  has settled (never rejects). Await it before acting on the current
  publisher — lvs-react 0.6.2 does in `setCameraEnabled` and
  `replaceLocalVideoTrack`.

## 0.4.3 — 2026-09-25 (replaceCameraTrack stopPrevious opt-out)

`replaceCameraTrack(kind, next, { stopPrevious: false })` keeps the
previous track live for effect pipelines that swap canvas and raw on the
same sender.

## 0.4.2 — 2026-06-10 (publishable to GitHub Packages, A4-prep)

No runtime behavior changes.

- Added `publishConfig.registry: https://npm.pkg.github.com` — the
  package can now be published to GitHub Packages. Sibling-repo
  `file:` pins keep working unchanged.
- Fixed the stale header comment in `src/index.js` claiming a CJS
  `./dist/cjs/index.cjs` entry exists — the package is ESM-source-only.
- `VERSION` export brought in line with the package version (was
  stuck at `0.1.0`).
- README install section now documents the GitHub Packages registry
  alongside the local `file:` pin workflow.

## 0.4.1 — 2026-06-03 (W3C MediaStreamTrack event bridge)

Fix for stale `LvsTrack.muted` in the decoder-truth path. Before this
release `LvsTrack._muted` was only updated from server-sent
`producer.state-changed` envelopes, replayed `producer.added` with a
`state.muted` field, and local `setLocalTrackMuted` calls. The W3C-
level `MediaStreamTrack.muted` flag (which the browser flips based on
actual decoder state — `true` when no decoded frames are flowing,
`false` when frames resume) was never bridged. UI consumers that gate
on `SessionTrack.muted` (e.g. ui-components `RemoteTileSlot`'s
`cameraOn` prop) saw stale `muted: true` forever after the inbound
decoder un-starved, leaving an Avatar on a tile whose `<video>` actually
had live frames.

Changes:

- **LvsTrack now extends `TypedEmitter`.** Same emitter API the rest of
  the SDK uses (`on` / `off` / `once` / `emit`). Existing code that
  treated `LvsTrack` as a plain object continues to work — emitter
  state is private (`this._listeners`).
- **Constructor attaches W3C event listeners** to the underlying
  MediaStreamTrack:
  - `mute`   → sets `_muted = true`, emits `'mute'` on the LvsTrack
  - `unmute` → sets `_muted = false`, emits `'unmute'` on the LvsTrack
  - `ended`  → emits `'ended'` on the LvsTrack (no `_muted` change)
- **Initial `_muted` seed** now honors both `mediaStreamTrack.muted`
  (W3C truth) AND `mediaStreamTrack.enabled === false` (legacy seed,
  for local tracks that were pre-muted via `setMuted`). A starved
  remote track no longer starts as un-muted only to be corrected
  microseconds later by an incoming `mute` event.
- **`stop()` detaches all W3C listeners** and clears the LvsTrack's own
  emitter listener set — no leaks on long-lived MediaStreamTrack
  objects when participants leave.
- Backward-compatible: existing `producer.state-changed` envelope path
  and `setLocalTrackMuted` call path are unchanged. Server truth still
  wins on the local-publish side; the W3C bridge only kicks in for
  decoder-level transitions that the server can't observe.

Tests: `test/track.test.js` (7 new tests) covers initial muted state,
mute/unmute/ended event re-emission, setMuted coexistence, and
listener cleanup.

## 0.3.0 — 2026-06-02 (Wave 6 of the lvs-react migration)

- **`SessionMember` + `SessionTrack` types** added as the canonical
  seat + track shapes. Carries `memberId` (deterministic per-session
  uuidv5 from JWT `mid` claim), `userId`, `isSelf`, `isOwner`,
  `displayName`, `tracks: SessionTrack[]`, `connectionQuality`, plus
  the legacy `participantId` aliased for back-compat. Both
  `LvsParticipant`/`LvsTrack` (legacy) and `SessionMember`/`SessionTrack`
  (new) ship side-by-side. Wave 7 will retire the legacy shape.
- **`LvsClient.memberId`** + **`LvsClient.userId`** getters read the
  Wave-5 JWT `mid` + `sub` claims. Null on legacy tokens (back-compat).
- ParticipantId resolution now prefers `claims.mid` over `claims.sub`
  for the fallback chain — keeps determinism across tabs of the same
  user when the legacy `participantId` claim isn't passed.

## 0.2.0 — 2026-06-01

- **`getAuthToken` async refresh hook** on `LvsClient`, `WhipPublisher`,
  `WhepSubscriber`, `StageDiscovery`. Called immediately before each WHIP/WHEP
  request and each `subscribe-channel` WS handshake (initial + every
  auto-reconnect). Lets a long-lived session survive the default 1-hour
  stage-token expiry without tearing down. `token` option is still required
  (used to decode JWT claims). Omitting `getAuthToken` keeps the static-token
  contract — full back-compat. (hub#1249 — SDK side)

## 0.1.0 — 2026-05-31

Initial release. First-class LVS-native client SDK; replacement for
`web-broadcast-shim`.

- `LvsClient` lifecycle (`connect`/`publishCamera`/`publishScreenShare`/`leave`/`destroy`).
- `LvsParticipant` typed surface with `tracks`, `audioLevel`,
  `connectionQuality`, `hasScreenShare`, `getTrack(kind)`.
- `LvsTrack` typed wrapper exposing `mediaStreamTrack`,
  `kind: 'audio' | 'video' | 'screen'`, `isScreenShare`,
  `getStats(): Promise<RTCStatsReport>`.
- Direct WHIP/WHEP signaling (no IVS-shape translation). `:screen` is a
  wire-level sub-pid only; the SDK surface uses `track.kind === 'screen'`
  on the original `LvsParticipant`.
- Channel WebSocket discovery via `StageDiscovery` (auto-reconnect,
  typed event stream).
- Typed event surface: `participantJoined/Left`, `trackPublished/Unpublished`,
  `audioLevelChanged`, `connectionQualityChanged`, `connectionStateChanged`,
  `recordingStateChanged`, `error`.
- Hand-written `src/index.d.ts` ships with the package.
- 41 unit tests using `node:test` + in-memory `RTCPeerConnection`/
  `WebSocket`/`fetch` mocks.

ESM-only entry. CJS support is intentionally deferred — modern Node
(≥20) and all major bundlers consume ESM directly. Consumers that need
synchronous `require()` should open an issue.
