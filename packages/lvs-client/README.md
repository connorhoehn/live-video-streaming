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

The SDK's 41-test suite uses `node:test` with in-memory mocks for
`RTCPeerConnection`, `WebSocket`, and `fetch` — no browser, no live
cluster needed for unit verification.

For end-to-end testing against a live cluster, see
`../realtime-examples/e2e/calls/` and `../realtime-examples/e2e/hangout/`.

## License

MIT.
