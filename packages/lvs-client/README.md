# @connorhoehn/lvs-client

First-class LVS-native client SDK. Direct WHIP/WHEP signaling against a
self-hosted [live-video-streaming](https://github.com/connorhoehn/live-video-streaming)
cluster.

This is the **replacement** for `web-broadcast-shim` (the AWS-IVS-shaped
client). It targets the LVS cluster directly with a native API surface,
without emulating IVS Stages.

## Install

Install it from a clone of this public repository; no registry login is needed:

```bash
git clone https://github.com/connorhoehn/live-video-streaming.git
npm install ./live-video-streaming/packages/lvs-client
```

The package is also on GitHub Packages, which asks for a token even for public
packages.

Sibling repos in local dev (Tilt) may instead pin via `file:`:

```jsonc
{
  "dependencies": {
    "@connorhoehn/lvs-client": "file:../live-video-streaming/packages/lvs-client"
  }
}
```

The package ships as ESM source — modern Node (≥20) and bundlers consume
it directly. No build step is required at install time.

## Quick start

```ts
import { LvsClient } from '@connorhoehn/lvs-client';

const client = new LvsClient({
  endpoint: 'https://my-cluster.example',
  token: '<participant JWT minted by your auth service>',
});

client.on('participantJoined', ({ participant }) => {
  console.log('joined:', participant.id);
});

client.on('trackPublished', ({ participant, track }) => {
  if (track.kind === 'video') {
    document.getElementById('remote').srcObject =
      new MediaStream([track.mediaStreamTrack]);
  }
});

await client.connect();

const cam = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
await client.publishCamera({
  audio: cam.getAudioTracks()[0],
  video: cam.getVideoTracks()[0],
});
```

## Concepts

### `LvsClient`

The top-level lifecycle object. One instance per channel.

```ts
const client = new LvsClient({ endpoint, token });
await client.connect();                  // open channel WS
await client.publishCamera({ audio, video });
await client.publishScreenShare({ video: screen });
await client.unpublishScreenShare();
await client.leave();                    // tear down, reusable
client.destroy();                        // final
```

### `LvsParticipant`

Represents one identity in the channel. Local participant is
`client.localParticipant`; remote participants surface through the
`participantJoined` event and `client.participants()`.

Screen-share tracks attach to the SAME `LvsParticipant` as the publisher
— there is no separate "alice:screen" peer on the SDK surface. Consumers
read `participant.tracks` and filter by `track.kind`.

### `LvsTrack`

Typed wrapper around `MediaStreamTrack`. The `kind` field is one of
`'audio' | 'video' | 'screen'` — `'screen'` is a first-class kind, NOT a
synthetic suffix. Each track exposes the underlying `mediaStreamTrack`
for `<video>` / `<audio>` rendering, plus `getStats(): Promise<RTCStatsReport>`
that forwards to the underlying peer connection.

```ts
const screen = client.localParticipant.getTrack('screen');
if (screen) {
  const stats = await screen.getStats();
  stats.forEach((s) => {
    if (s.type === 'outbound-rtp' && s.kind === 'video') {
      console.log('screen bitrate', s.bytesSent);
    }
  });
}
```

## Events

`LvsClient` emits the following typed events:

| Event                       | Payload                                         |
|-----------------------------|-------------------------------------------------|
| `participantJoined`         | `{ participant }`                               |
| `participantLeft`           | `{ participant }`                               |
| `trackPublished`            | `{ participant, track }`                        |
| `trackUnpublished`          | `{ participant, track }`                        |
| `audioLevelChanged`         | `{ participant, audioLevel: 0..1 }` — from LVS's server-side levels when the server sends them, else from getStats() sampling |
| `audioLevels`               | `{ levels: [{ participant, audioLevel, volume }] }` — server report, loudest first; absent = silent, `[]` = nobody speaking |
| `activeSpeakerChanged`      | `{ participant \| null, participantId \| null }` — LVS's dominant speaker (may be the local participant); also `client.activeSpeaker` / `client.activeSpeakerId` |
| `viewerCountChanged`        | `{ viewerCount, approximate, channelArn, occurredAt }` — the channel's cluster-wide audience, on change (about once per 2 s at most); also `client.viewerCount` (null until known) / `client.viewerCountApproximate` |
| `connectionQualityChanged`  | `{ participant, connectionQuality }`            |
| `connectionStateChanged`    | `state: 'disconnected' \| 'connecting' \| ...`  |
| `recordingStateChanged`     | `{ state, recordingId?, channelArn? }`          |
| `participantUpdated`        | `{ participant }` (name/userId arrived, screen share ended) |
| `producerStateChanged`      | `{ producerId, participantId, kind, state }`    |
| `serverGoingAway`           | `{ reason, reconnect, retryAfterMs, reconnectInMs }` — the pod is draining; the stage socket moves by itself, no error |
| `publishRevoked`            | `{ participantId, userId, reason, participant, isLocal, source }` — LVS revoked someone's publishing (see below) |
| `publishGranted`            | same payload — publishing granted (back) |
| `message`                   | any stage-WS frame without a named event        |
| `error`                     | `err: Error`                                    |

Listeners follow Node-style `on / off / once`. Throwing listeners are
caught and reported via `error`.

## Participants and publish control

LVS keeps a participant resource per channel (AWS IVS ListParticipants /
GetParticipant) and lets the channel owner revoke a participant's
publishing without a kick, and grant it back — the co-host / guest-invite
flow.

```ts
import { LvsParticipantsClient } from '@connorhoehn/lvs-client';

// Server side: the stream key (or admin / service token) is an owner credential.
const owner = new LvsParticipantsClient({ endpoint, channelArn, token: streamKey });

const { participants, nextToken } = await owner.listParticipants({
  filterByState: 'CONNECTED', filterByPublished: true, maxResults: 50,
});
const nia = await owner.getParticipant('nia-j1');       // LVS_NOT_FOUND when unknown
await owner.revokePublish('nia-j1', { reason: 'off topic' });
await owner.grantPublish('nia-j1');

// Mint a participant token with attributes (checked before sending).
const { participantToken } = await owner.createParticipantToken({
  role: 'publisher', participantId: 'guest-1', displayName: 'Guest', attributes: { seat: 'guest' },
});
```

- **Credential.** `token`, or `getAuthToken()` called before every request
  — the same two options as `LvsClient`, nothing new. The server decides by
  credential: the stream key, admin or service token may do everything and
  read the owner-level view (`publishRevoked`, `publishPermission`,
  `identities`, `connections`, `sdkVersion`, browser / OS); a participant
  token may list and read the reduced view and is refused revoke, grant and
  minting (403). `LvsClient` has `listParticipants`, `getParticipant`,
  `revokePublish` and `grantPublish` too, with its own token: a participant
  client reads the reduced view; an `LvsClient` built on a stream key (pass
  `channelArn`) can moderate. Keep owner credentials on a server.
- **Pages.** `listParticipants` always asks for a page (default
  `maxResults` 100, the server's maximum) and returns `{ participants,
  nextToken, storeTruncated }`; pass `nextToken` back for the next.
  `storeTruncated` is the server's X-LVS-Participants-Truncated, readable
  only same-origin or outside a browser.
- **Errors.** Refusals reject with `LvsRequestError`: `code`
  `LVS_BAD_REQUEST` / `LVS_UNAUTHORIZED` / `LVS_FORBIDDEN` /
  `LVS_NOT_FOUND` / `LVS_CONFLICT` / `LVS_RATE_LIMITED` / `LVS_UNAVAILABLE` /
  `LVS_HTTP_ERROR`, `status`, and the server's `serverError` text. Arguments
  the server would refuse (a bad filter, `maxResults` outside 1–100, a reason
  over 256 characters) reject locally with `LVS_INVALID_ARGUMENT`.
- **Attributes.** `validateParticipantAttributes(attrs)` applies the
  server's bounds (`PARTICIPANT_ATTRIBUTE_LIMITS`: 1024 UTF-8 bytes of keys
  plus values, keys of 1–128 bytes without control characters, at most 64
  entries, string values) and throws `LvsAttributesError` (`code:
  'LVS_INVALID_ATTRIBUTES'`, `reason` naming the rule). `createParticipantToken`
  runs it first. Remote participants carry the publisher's token attributes
  in `participant.attributes` (from `producer.added` and the `subscribed`
  snapshot), next to the server-stamped `displayName` / `userId`.

### When the local participant is revoked or granted

`LvsClient` hears `participant.publish-revoked` / `participant.publish-granted`
on the stage socket. A frame is about the local participant when it names
any of its token identities or its user id (a revocation covers every tab of
the user).

- **Revoked:** the client stops and releases its camera and screen
  publishers — no WHIP DELETE, LVS already closed the transports — and emits
  `trackUnpublished` for each track, then `publishRevoked` (`isLocal: true`).
  It stays connected and keeps viewing. It does not republish. Media tracks
  stay yours to stop, as with `unpublishCamera()`. `client.canPublish` is
  false and `client.publishRevoked` true until a grant.
- **A WHIP refused with `403 { reason: 'publish_revoked' }`** (a publish
  while revoked, or after rejoining) rejects with `code:
  'LVS_PUBLISH_REVOKED'`, `final: true`, `status: 403`. It is not retried
  and not emitted as `error`; `publishRevoked` fires (`source: 'whip'`).
  Other WHIP refusals keep emitting `error`, now with `status` and the
  server's `reason`.
- **Granted:** `publishGranted` (`isLocal: true`), `canPublish` true. Nothing
  publishes by itself: call `publishCamera()` when the app chooses. That
  first WHIP calls `getAuthToken({ forceRefresh: true, reason:
  'publish-granted' })`. **A token provider must then return a token minted
  after the grant**, not a cached one: for a `/api/sessions` participant,
  have your backend call `POST /api/sessions/:id/refresh-token`, which mints
  the publisher role once LVS recorded the grant; a publisher token from
  `participant-tokens` keeps working as is. Without `getAuthToken` the
  client keeps using `token`. If the forced call throws, the publish rejects
  and the next WHIP asks again.

Remote participants: `participant.publishRevoked` follows the frames and
`participantUpdated` fires when it changes; `publishRevoked` /
`publishGranted` carry `isLocal: false` (`participant` is null when the
frame names someone not in the roster).

### SDK version

`LvsClient` reports `SDK_VERSION` (`lvs-client/<VERSION>`) as the
`X-LVS-SDK-Version` header on WHIP and the stage socket's `?sdkVersion=`
(browsers cannot set WebSocket headers). LVS shows it as the participant's
`sdkVersion`.

## Chat

`LvsChatClient` talks to LVS chat, the IVS Chat-shaped socket at
`/api/channels/:arn/chat/socket`. It is independent of `LvsClient`: chat
uses its own token (`POST /api/channels/:arn/chat-tokens`, minted by your
backend with the admin token) and its own socket. The wire contract is
`docs/chat-client-contract.md` in the live-video-streaming repo.

```ts
import { LvsChatClient } from '@connorhoehn/lvs-client';

const chat = new LvsChatClient({
  endpoint: 'https://my-cluster.example',
  // Called before every connect and reconnect. Or pass `token` for a fixed one.
  getAuthToken: () => fetch('/my-backend/chat-token').then((r) => r.text()),
  channelArn: 'arn:aws:ivs:…:channel/abc', // defaults to the token's `arn` claim
});

chat.on('message', (m) => render(m.sender.userId, m.content, m.attributes));
chat.on('messageDeleted', ({ id }) => remove(id));
chat.on('pinned', (pin) => showPin(pin.message));
chat.on('unpinned', () => hidePin());
// The channel's viewer count (EVENT `viewer-count:changed`); also chat.viewerCount.
chat.on('viewerCountChanged', ({ viewerCount, approximate }) => showViewers(viewerCount, approximate));
chat.on('closed', (info) => {
  // 'kicked' (4001), 'banned' (4003), 'replaced' (4029), 'unauthorized',
  // 'token_expired', 'unreachable', ... — the client will not retry these.
  showEnded(info.outcome, info.reason);
});

await chat.connect();

try {
  const sent = await chat.sendMessage('hello', { attributes: { color: 'red' } });
  console.log('delivered as', sent.id);
} catch (err) {
  // err.code: CONTENT_TOO_LONG, TOO_MANY_ATTRIBUTES, ATTRIBUTES_TOO_LARGE,
  // FRAME_TOO_LARGE (refused locally), RATE_LIMITED / SLOW_MODE (with
  // err.retryAfterMs), REVIEW_DENIED, CAPABILITY_DENIED, TIMEOUT, ...
}

chat.disconnect(); // closes the socket, cancels reconnects and request timers
```

What it does:

- **Token transport.** `Authorization: Bearer` where the WebSocket
  implementation can set headers (Node's built-in `WebSocket`, the `ws`
  package); `?token=` in browsers, which LVS accepts only with
  `LVS_LEGACY_QUERY_TOKEN_ENABLED=true` (or behind a proxy that adds the
  header). Force either with `tokenTransport: 'header' | 'query'`.
- **Refused before connecting**: a token that is not a chat token
  (`token_type_mismatch`), is for another channel (`channel_mismatch`) or has
  expired (`token_expired`) — the server would refuse it, so no socket opens.
- **Limits** (`CHAT_LIMIT_DEFAULTS`, override with `limits` when the server's
  `CHAT_*` env differs): 500 code points of content, 10 attributes, 1024
  bytes of attribute keys plus values, 256-code-point reasons, 128-character
  ids, 8192-byte frames. Over-limit actions reject with an
  `LvsChatLimitError` and nothing is sent; the server would otherwise answer
  400, or close the whole socket (1009) for an oversized frame.
  `validateChatMessage()` runs the same check, e.g. as the user types.
- **Rate limit and slow mode.** A `429` rejects the send with `RATE_LIMITED`
  or `SLOW_MODE` and the server's `retryAfterMs`; sends inside that wait are
  then refused locally with the time left. LVS does not announce slow-mode
  changes, so `slowMode` (`slowModeChanged`) is learnt from refusals, or from
  `refreshSlowMode()` when you pass `readToken` (a stage token, playback
  token or stream key — the route does not accept chat tokens). Tokens with
  `DELETE_MESSAGE` / `DISCONNECT_USER` are exempt (`slowMode.exempt`).
- **History.** LVS replays the last 50 messages (and the current pin) on
  every connect. `message` fires once per message id, so a reconnect does
  not duplicate them.
- **Reconnect.** Closes 1005 / 1006 / 1001 / 1011 / 1009 and failed upgrades
  with an unknown status are retried with exponential backoff and equal
  jitter (`reconnect: { baseDelayMs: 500, maxDelayMs: 30000, maxAttempts: 12 }`),
  `getAuthToken()` being called before each attempt; after `maxAttempts` the
  session ends as `unreachable`. A moderator disconnect (4001), a ban
  (4003), a newer socket of the same user (4029) and a 401 / 403 upgrade end
  the session at once. Browsers hide the status of a refused upgrade, so
  there a bad token looks like a dropped connection until the attempts run
  out.
- **Moderation.** `deleteMessage(id, { reason })` and
  `disconnectUser(userId, { reason })` (token capabilities `DELETE_MESSAGE`,
  `DISCONNECT_USER`) resolve when the server's broadcast arrives;
  `pinMessage(id)` / `unpinMessage()` call `PUT` / `DELETE /chat/pin` with
  the same moderator token.

`connect()` resolves when the socket opens. LVS checks bans after the
upgrade, so a banned user's `connect()` resolves and `closed` (`banned`)
follows straight away. The server ignores frames that arrive while it is
still replaying history, so a send issued in the first moments of a
connection can end in `TIMEOUT` (`requestTimeoutMs`, default 15 s).

| Event              | Payload |
|--------------------|---------|
| `stateChanged`     | `'disconnected' \| 'connecting' \| 'connected' \| 'reconnecting'` |
| `connected`        | `{ reconnected }` |
| `message`          | `{ id, requestId, content, attributes, sendTime, sender: { userId, attributes } }` |
| `messageDeleted`   | `{ id, reason, deleteTime }` |
| `userDisconnected` | `{ userId, reason, disconnectTime, self }` |
| `pinned`           | `{ eventId, messageId, pinTime, message }` (also `chat.pinnedMessage`) |
| `unpinned`         | `{ messageId, reason: 'UNPINNED' \| 'MESSAGE_DELETED' }` |
| `event`            | every `EVENT` frame, `{ id, eventName, attributes, sendTime }` |
| `slowModeChanged`  | `{ intervalSeconds, cooldownUntil, exempt }` |
| `serverError`      | an `ERROR` that answers no request (e.g. the connection-limit notice before 4029) |
| `reconnecting`     | `{ attempt, delayMs, close }` |
| `closed`           | `{ outcome, code, reason, status?, willReconnect: false }` |

## Lower-level building blocks

If you need to compose your own flow (e.g. for an embedder or a custom
fan-out strategy), the SDK exports its transport primitives:

```ts
import { WhipPublisher, WhepSubscriber, StageDiscovery } from '@connorhoehn/lvs-client';
```

These are the same classes `LvsClient` uses internally — same options,
same event surface. See `src/index.d.ts` for the full typed API.

## Differences from `web-broadcast-shim`

| `web-broadcast-shim`            | `@connorhoehn/lvs-client`                |
|---------------------------------|------------------------------------------|
| `new Stage(token, strategy)`    | `new LvsClient({ endpoint, token })`     |
| `stage.join({ endpoint })`      | `client.connect()`                       |
| `stage.publish(MediaStream)`    | `client.publishCamera({ audio, video })` |
| `StageEvents.STAGE_PARTICIPANT_JOINED` | `participantJoined`               |
| `StageEvents.STAGE_PARTICIPANT_PUBLISHED` | `trackPublished`               |
| `StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL` | `audioLevelChanged`          |
| `StageParticipantPublishState` enum | implicit (no AWS-shaped state machine) |
| participant id may include `:screen` suffix | `participant.id` is the base; `track.kind === 'screen'` |
| `pc.getStats()` not exposed     | `track.getStats(): Promise<RTCStatsReport>` |

Side-by-side migration examples: see
`docs/migration/web-broadcast-shim-to-lvs-client.md` in the live-video-streaming repo.

## Testing

```bash
npm test
```

The SDK's suite uses `node:test` with in-memory mocks for
`RTCPeerConnection`, `WebSocket`, and `fetch` — no browser, no live
cluster needed for unit verification. The chat client is also run against
the real chat server code in process by `test/chat-client-sdk.test.js` at
the repo root (`node --test test/chat-client-sdk.test.js`).

For end-to-end testing against a live cluster, see
`../realtime-examples/e2e/calls/` and `../realtime-examples/e2e/hangout/`.

## License

MIT.
