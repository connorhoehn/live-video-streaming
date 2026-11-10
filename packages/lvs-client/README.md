# @connorhoehn/lvs-client

First-class LVS-native client SDK. Direct WHIP/WHEP signaling against a
self-hosted [live-video-streaming](https://github.com/connorhoehn/live-video-streaming)
cluster.

This is the **replacement** for `web-broadcast-shim` (the AWS-IVS-shaped
client). It targets the LVS cluster directly with a native API surface,
without emulating IVS Stages.

## Install

Published to GitHub Packages. Point the `@connorhoehn` scope at the registry
(`.npmrc`: `@connorhoehn:registry=https://npm.pkg.github.com`), then:

```bash
npm install @connorhoehn/lvs-client
```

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
| `message`                   | any stage-WS frame without a named event        |
| `error`                     | `err: Error`                                    |

Listeners follow Node-style `on / off / once`. Throwing listeners are
caught and reported via `error`.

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
