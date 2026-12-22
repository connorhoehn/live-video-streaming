# @connorhoehn/lvs-react

React hooks for [live-video-streaming](https://github.com/connorhoehn/live-video-streaming). Drop-in
replacement for `@connorhoehn/realtime-modules/client/video` — same public API surface, but the
implementation wraps [`@connorhoehn/lvs-client`](../lvs-client) (the LVS-native SDK) underneath
instead of carrying its own WHIP/WHEP transport.

## Why this exists

The video subset of `realtime-modules` was a parallel implementation of `lvs-client`. Same protocol,
two repos, two release cadences. Every WHIP/WHEP/stage-WS bug required deciding "is this the
realtime-modules layer's fault or the SFU's?"

This package collapses the two into one. The React hooks live next to the server they wrap, and
ship with the SFU release cycle. Same protocol, one implementation.

## Drop-in compatibility

`lvs-react` exports the same symbols with the same signatures as `@connorhoehn/realtime-modules/client/video`
as of `realtime-modules-v0.11.1`. Migration is a vite alias plus a `sed` across import paths — no
component code changes.

```ts
// before
import { useLVSHangout, LVSProvider, decodeArn } from '@connorhoehn/realtime-modules/client/video';

// after
import { useLVSHangout, LVSProvider, decodeArn } from '@connorhoehn/lvs-react';
```

## Install

Install it from a clone of this public repository; no registry login is needed:

```bash
git clone https://github.com/connorhoehn/live-video-streaming.git
npm install ./live-video-streaming/packages/lvs-client ./live-video-streaming/packages/lvs-react
```

The package is also on GitHub Packages, which asks for a token even for public
packages.

`@connorhoehn/lvs-client` (and `react >= 18`) are peer dependencies — the
consuming app provides them, so only one copy of the client SDK exists in
the bundle.

### Local file: pin (Tilt sibling-repo workflow)

Sibling repos in local dev may instead pin both packages via `file:` paths,
matching the historical `web-broadcast-shim` pattern WSG already uses:

```jsonc
// frontend/package.json (sibling repo, e.g. realtime-examples/frontend)
{
  "dependencies": {
    "@connorhoehn/lvs-client": "file:../live-video-streaming/packages/lvs-client",
    "@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"
  }
}
```

Then `npm install` from the sibling repo wires `node_modules/@connorhoehn/lvs-react/` to the
SFU repo's source. Tilt's existing rsync of `live-video-streaming/` to sibling workspaces keeps it
fresh across edits — no rebuild step. The direct `lvs-client` pin satisfies lvs-react's
peer dependency without touching the registry.

## What's included

- `LVSProvider`, `useLVSContext`, `useSafeLVSContext` — full parity.
- `useLVSHangout` — full parity, including aggregate `connectionState`, a `screenStream`
  MediaStream wrapper, `firstSeenAt`/`subscriberMs` ghost-producer fields, `setCameraEnabled`
  that survives stopped tracks, a `'waiting-for-producer'` state distinct from network failure,
  exponential-backoff stage-WS reconnect, JWT expiry preemption, StrictMode epoch tagging, a
  normalized stats stream, and the channel's `viewerCount` / `viewerCountApproximate`.
- `useLVSPublisher`, `useLVSSubscriber` — light-touch parity.
- `useLVSRecordings` (LVS `GET /api/channels/:arn/recordings`) and `useLVSHlsPlayer` (DVR
  playlist URL for a time window) — same signatures as realtime-modules. `useLiveCaptions` is
  not provided: captions come from the gateway, use realtime-modules' hook.
- Transport re-exports (`whipPublish`, `whepPublish`, `fetchIceServers`, `LVSApiError`,
  `waitForIceGather`, `formatBitrate`, `classifyNetQ`, `decodeJwt`, `decodeArn`) — proxy to
  `@connorhoehn/lvs-client` helpers (or thin local helpers where lvs-client doesn't cover).
- `useLVSChat` — LVS chat (below). Not part of realtime-modules' surface; additive.
- Participants and publish control (below): `useLVSHangout`'s `canPublish` / `publishRevoked` /
  `startPublishing` and members' `attributes`, and `useLVSParticipants`. Additive.

## Chat: `useLVSChat`

A hook over lvs-client's `LvsChatClient` (one chat socket per hook). It
holds the message list and the rest of the chat state; it renders nothing.

```jsx
import { useLVSChat } from '@connorhoehn/lvs-react';

function Chat({ chatToken }) {
  const {
    messages,          // oldest first, de-duplicated, deletes applied (last 200)
    pinnedMessage,     // { messageId, message, pinTime } | null
    viewerCount,       // the channel's audience across the cluster, or null until known
    viewerCountApproximate, // true for rounded large counts and HLS estimates
    connectionState,   // 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
    closeInfo,         // how the socket last ended: { outcome: 'banned' | 'kicked' | ... }
    slowMode,          // { intervalSeconds, cooldownUntil, exempt }
    cooldownUntil,     // epoch ms a RATE_LIMITED / SLOW_MODE refusal asked us to wait until
    error,             // last LvsChatError (refused send, server ERROR, session end)
    sendMessage, deleteMessage, disconnectUser, pinMessage, unpinMessage,
    reconnect, clearError, isModerator, userId,
  } = useLVSChat({ token: chatToken }); // baseUrl from <LVSProvider>, or pass baseUrl

  // sendMessage rejects as well as setting `error`; catch it where you call it.
  const send = (text) => sendMessage(text, { attributes: { color: 'red' } }).catch(() => {});
}
```

- Options: `token` and/or `getAuthToken` (a chat token, not the stage token
  LVSProvider's `getAuthToken` returns), `channelArn` (default: the token's
  `arn`), `baseUrl` (default: LVSProvider), `enabled`, `maxMessages`,
  `clientOptions` (passed to `LvsChatClient`: `tokenTransport`, `limits`,
  `reconnect`, `readToken`, `WebSocketImpl`, ...).
- A new `token` value is used on the next reconnect without closing the
  socket; after a close a token can fix (`unauthorized`, `token_expired`,
  `unreachable`, ...) it reconnects. A different user (`sub`), channel or
  `baseUrl` replaces the socket and clears the state. A ban, kick or
  replacement is never retried; `reconnect()` tries again on request.
- StrictMode: connecting and closing settle in a microtask behind a
  reference count, so the mount → unmount → mount double-invoke opens one
  socket; unmount closes it and removes every listener and timer.
- `createChatSession` and `reduceChatState` (the framework-free store and
  reducer behind the hook) are exported for tests and non-React bindings.
- Needs an `@connorhoehn/lvs-client` that exports `LvsChatClient` (the
  release after 0.5.1). With an older one the rest of this package still
  loads at runtime and the hook reports the problem in `error`; the
  TypeScript declarations import the chat types from lvs-client and need
  the new release.

## Participants and publish control

LVS can revoke a participant's publishing without a kick and grant it back
(`POST /api/channels/:arn/participants/:participantId/revoke-publish` /
`grant-publish`), and carries participant-token `attributes`
(CreateParticipantToken) to everyone in the stage.

### In `useLVSHangout`

```jsx
const {
  members,              // each member: attributes (token attributes), publishRevoked
  canPublish,           // false while revoked (and for a subscriber token until a grant)
  publishRevoked,       // true while LVS has revoked our publishing
  publishRevokedReason, // the moderator's reason, or null
  startPublishing,      // publish camera + mic again after a grant
} = useLVSHangout({ stageToken, participantId, userId, refreshStageToken });

// e.g. on a "you can speak now" prompt, after publishRevoked went false:
await startPublishing(); // true when publishing; false if still revoked
```

- **Revoked.** lvs-client has released the camera and screen publishers
  (LVS closed their transports); the hook stops the camera and microphone it
  acquired, sets `isCameraEnabled` / `isScreenSharing` false, and the call
  stays up as a viewer (`isJoined`, `connectionState` unchanged, no
  `error`). Nothing republishes: `enableCamera`, `disableCamera`,
  `setCameraEnabled`, `startScreenShare` and `replaceLocalVideoTrack` do
  nothing while it holds. Joining while revoked joins as a viewer instead of
  failing.
- **Granted.** `canPublish` turns true; the hook does not publish by
  itself. `startPublishing({ media? })` acquires media (through
  `transformVideoTrack`) and publishes. Its WHIP first asks for a fresh
  token: with `refreshStageToken` wired the hook calls it whatever the
  token's remaining life (for a `/api/sessions` participant the refresh then
  mints the publisher role). If you pass your own `getAuthToken` (option or
  LVSProvider), it receives `{ forceRefresh: true, reason:
  'publish-granted' }` on that call and must return a token minted after the
  grant, not a cached one. A failed forced refresh rejects `startPublishing`
  and is retried on the next call.

### `useLVSParticipants`

```jsx
import { useLVSParticipants } from '@connorhoehn/lvs-react';

const {
  participants,   // owner-level records (or the reduced view for a participant token)
  nextToken, loadMore, refetch, isLoading, error, storeTruncated,
  getParticipant, revokePublish, grantPublish,
} = useLVSParticipants({
  channelArn,
  getAuthToken: () => fetch('/my-backend/lvs-owner-token').then((r) => r.text()),
  filterByState: 'CONNECTED', // also filterByUserId, filterByPublished, maxResults
});

await revokePublish(p.participantId, { reason: 'off topic' }); // entry replaced with the answer
await grantPublish(p.participantId);
```

- The credential decides what works (the server's rule): the stream key,
  admin or service token may revoke and grant and read the owner-level view
  (`publishRevoked`, `publishPermission`, `sdkVersion`, …); a participant
  token reads the reduced view and revoke / grant reject with `code:
  'LVS_FORBIDDEN'`. Keep owner credentials on a server.
- `authToken` (fixed) or `getAuthToken` (called per request; else
  LVSProvider's). `enabled: false` or no `channelArn` keeps it idle.
- `reduceParticipantsState` and `createParticipantsClient` (the reducer and
  the lvs-client factory behind it) and `reducePublishState` /
  `isPublishRevokedError` are exported for tests and non-React bindings.
- Needs an `@connorhoehn/lvs-client` with `LvsParticipantsClient` and the
  publish-control events (the release after 0.5.1). With an older one the
  package still loads, `useLVSParticipants` reports the problem in `error`,
  and `useLVSHangout` simply never sees a revoke.
