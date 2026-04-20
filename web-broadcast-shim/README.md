# @local-ivs/web-broadcast

Browser-side SDK that mimics the API surface of AWS's
[`@amazon-ivs/web-broadcast`](https://docs.aws.amazon.com/ivs/latest/RealTimeUserGuide/broadcast-web.html)
`Stage` class, but talks to a self-hosted IVS-compatible cluster using:

- **WHIP** (`POST /whip`) — publish your local camera/mic.
- **WHEP** (`POST /whep`) — subscribe to remote participants.
- **WebSocket** (`/ws`) — participant discovery
  (`producer.added`, `producer.removed`, `participant.left`).

No build tooling. No dependencies. Pure ESM, browser-native APIs only
(`RTCPeerConnection`, `fetch`, `WebSocket`).

## Install

This package is local-only; reference it from your app's `package.json` via a
file path or workspace alias, e.g.:

```jsonc
{
  "dependencies": {
    "@local-ivs/web-broadcast": "file:../web-broadcast-shim"
  }
}
```

## Usage

```js
// Before (AWS):
import { Stage, LocalStageStream, StageEvents } from 'amazon-ivs-web-broadcast';

// After (local):
import { Stage, LocalStageStream, StageEvents } from '@local-ivs/web-broadcast';

const token = '...'; // your JWT or streamKey
const localMedia = await navigator.mediaDevices.getUserMedia({
  audio: true, video: true,
});

const camera = new LocalStageStream(localMedia.getVideoTracks()[0]);
const mic    = new LocalStageStream(localMedia.getAudioTracks()[0]);

const strategy = {
  stageStreamsToPublish:        () => [camera, mic],
  shouldPublishParticipant:     (_p) => true,
  shouldSubscribeToParticipant: (_p) => 'audio-video',
};

const stage = new Stage(token, strategy);

stage.addEventListener(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED,
  (participant, streams) => {
    console.log('remote streams from', participant.id, streams);
  });

await stage.join({ endpoint: 'https://your-cluster.local' });
```

## API parity

| AWS                                                  | This shim |
| ---------------------------------------------------- | --------- |
| `Stage(token, strategy)`                             | yes       |
| `stage.join()`                                       | `stage.join({ endpoint })` (see migration note) |
| `stage.leave()`                                      | yes       |
| `stage.publish(stream)` / `stage.unpublish()`        | yes       |
| `addEventListener` / `removeEventListener`           | yes       |
| `LocalStageStream` (`setMuted`, `getMediaStreamTrack`) | yes     |
| `StageEvents` enum                                   | yes       |
| `StageConnectionState` enum                          | yes       |
| `SubscribeType` enum                                 | yes       |
| `StageParticipantPublishState`                       | yes       |
| `StageParticipantSubscribeState`                     | yes       |

## Events

```js
import { StageEvents } from '@local-ivs/web-broadcast';

stage.addEventListener(StageEvents.STAGE_CONNECTION_STATE_CHANGED, (state) => {});
stage.addEventListener(StageEvents.STAGE_PARTICIPANT_PUBLISHED,    (p) => {});
stage.addEventListener(StageEvents.STAGE_PARTICIPANT_UNPUBLISHED,  (p) => {});
stage.addEventListener(StageEvents.STAGE_PARTICIPANT_LEFT,         (p) => {});
stage.addEventListener(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED,
  (p, streams) => {});
stage.addEventListener(StageEvents.STAGE_PARTICIPANT_STREAMS_REMOVED,
  (p, streams) => {});
```

## Migration nuances vs. AWS

- **`endpoint` is required.** AWS bakes the regional endpoint into your
  `token`; ours doesn't. Pass `endpoint: 'https://your-cluster.local'` (or
  whichever URL routes to your coordinator/SFU edge) to `join()`.
- **Token format.** This shim treats `token` as either a JWT (it will decode
  the payload to extract an `arn`/`participantId` claim, with no signature
  validation) or an opaque stream key. It is forwarded as
  `Authorization: Bearer <token>` on WHIP/WHEP/WS.
- **Discovery transport.** AWS uses an internal signaling channel; we use a
  plain WebSocket at `<endpoint>/ws` and listen for
  `producer.added` / `producer.removed` / `participant.left` messages.
- **No SimulcastLayers / Stage analytics yet.** Add these in later phases.

## Development

There is no build step. Source lives under `src/` and ships as-is.

To smoke test in a real browser, open
[`test/smoke.html`](./test/smoke.html) — see the file for instructions.
