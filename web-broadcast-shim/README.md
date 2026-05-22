# @local-ivs/web-broadcast

Browser-side **drop-in shim** for AWS's
[`amazon-ivs-web-broadcast`](https://docs.aws.amazon.com/ivs/latest/RealTimeUserGuide/broadcast-web.html)
SDK that targets a self-hosted LVS cluster using:

- **WHIP** (`POST /api/channels/:arn/whip`) — publish your local camera/mic.
- **WHEP** (`POST /api/channels/:arn/whep`) — subscribe to remote participants.
- **WebSocket** (`/api/channels/:arn/ws`) — participant discovery
  (`producer.added`, `producer.removed`, `participant.left`).

No build tooling. No dependencies. Pure ESM, browser-native APIs only
(`RTCPeerConnection`, `fetch`, `WebSocket`).

The package name (`@local-ivs/web-broadcast`) is intentional — consumers
either depend on it directly OR alias `amazon-ivs-web-broadcast` to it in
their bundler config, so no consumer source code needs to change.

## Install

This package is private and consumed via a file path. Add to your app's
`package.json`:

```jsonc
{
  "dependencies": {
    "@local-ivs/web-broadcast": "file:../live-video-streaming/web-broadcast-shim"
  }
}
```

For codebases that import `amazon-ivs-web-broadcast` directly (gateway
frontend, VNL, ui-components), add a bundler alias instead of touching every
call site:

```ts
// vite.config.ts
resolve: {
  alias: {
    'amazon-ivs-web-broadcast': '@local-ivs/web-broadcast',
  },
},
optimizeDeps: {
  // file:-linked deps must be excluded so Vite doesn't freeze a stale copy.
  exclude: ['@local-ivs/web-broadcast'],
},
```

## Usage

```ts
// Either import shape works — the shim is API-compatible.
import IVSBroadcastClient, {
  Stage,
  LocalStageStream,
  StageStrategy,
  SubscribeType,
  StageEvents,
} from 'amazon-ivs-web-broadcast'; // aliased to @local-ivs/web-broadcast

const localMedia = await navigator.mediaDevices.getUserMedia({
  audio: true, video: true,
});

const camera = new LocalStageStream(localMedia.getVideoTracks()[0]);
const mic    = new LocalStageStream(localMedia.getAudioTracks()[0]);

const strategy: StageStrategy = {
  stageStreamsToPublish:        () => [camera, mic],
  shouldPublishParticipant:     () => true,
  shouldSubscribeToParticipant: () => SubscribeType.AUDIO_VIDEO,
};

const stage = new Stage(participantToken, strategy);

stage.on(StageEvents.STAGE_PARTICIPANT_JOINED, (p) => {
  console.log('remote joined', p.id);
});
stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED, (p, streams) => {
  // attach streams[0] to a <video>
});

// `endpoint` is optional — defaults to window.location.origin so apps
// that fetch the participant token from the same origin "just work".
await stage.join();

// Hot-swap publish (e.g. screen-share)…
camera.setMuted(true);
stage.refreshStrategy();

await stage.leave();
```

## API coverage matrix

| AWS API                                                     | Shim status |
| ----------------------------------------------------------- | ----------- |
| `new Stage(token, strategy)`                                | **implemented** |
| `stage.join()` / `stage.join({ endpoint })`                 | **implemented** (defaults endpoint to `window.location.origin`) |
| `stage.leave()`                                             | **implemented** |
| `stage.publish(stream)` / `stage.unpublish()`               | **implemented** |
| `stage.refreshStrategy()`                                   | **implemented** (replaceTrack-by-kind + add/remove) |
| `stage.on(event, handler)` / `addEventListener` / `off` / `removeEventListener` | **implemented** |
| `LocalStageStream(track)` — `.mediaStreamTrack`, `.setMuted()`, `.isMuted`, `.getMediaStreamTrack()` | **implemented** |
| `StageEvents.STAGE_PARTICIPANT_JOINED`                      | **implemented** (fires once per participant) |
| `StageEvents.STAGE_PARTICIPANT_PUBLISHED` / `UNPUBLISHED`   | **implemented** |
| `StageEvents.STAGE_PARTICIPANT_LEFT`                        | **implemented** |
| `StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED` / `REMOVED`   | **implemented** |
| `StageEvents.STAGE_CONNECTION_STATE_CHANGED`                | **implemented** |
| `StageConnectionState` / `SubscribeType` / `StageParticipantPublishState` / `StageParticipantSubscribeState` enums | **implemented** |
| Auto-reconnect on publisher/subscriber PC failure           | **implemented** (1s debounce, no infinite loop) |
| WS auto-reconnect on close                                  | **implemented** |
| JWT claim decoding for `arn` / `participantId`              | **implemented** (no signature validation) |
| `IVSBroadcastClient.create(...)` (RTMP ingest)              | **stub** — `startBroadcast()` throws, `stopBroadcast()` no-ops |
| `STANDARD_LANDSCAPE` / `STANDARD_PORTRAIT` / `BASIC_LANDSCAPE` presets | **implemented** (shape only — RTMP path is stubbed) |
| `attachPreview()`, `addVideoInputDevice()`, etc.            | **stub** (throws) |
| Simulcast layers, bandwidth adaptation, analytics           | **not implemented** |
| `StageRecorder`                                             | **not implemented** |
| `Stage.publishOnly` / `Stage.subscribeOnly` modes           | **emulated via `shouldPublishParticipant: () => false`** |

## Events

```ts
import { StageEvents } from '@local-ivs/web-broadcast';

stage.on(StageEvents.STAGE_PARTICIPANT_JOINED,           (p) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_PUBLISHED,        (p) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_UNPUBLISHED,      (p) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_LEFT,             (p) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED,    (p, streams) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_REMOVED,  (p, streams) => {});
stage.on(StageEvents.STAGE_CONNECTION_STATE_CHANGED,     (state) => {});
```

## Migration nuances vs. AWS

- **`endpoint` is optional, defaults to `window.location.origin`.** AWS
  bakes the regional endpoint into your `token`; ours doesn't. If your app
  serves the LVS API on a different host, pass it explicitly:
  `await stage.join({ endpoint: 'https://lvs.example.com' })`.
- **URL paths are channel-scoped.** WHIP / WHEP / WS are all under
  `/api/channels/:arn/...`. The shim extracts the channel ARN from the JWT
  `arn` / `channelArn` / `stageArn` claim.
- **Token format.** Treated as either a JWT (payload decoded for `arn`,
  `participantId`, `sub` claims — no signature validation) or an opaque
  stream key. Forwarded as `Authorization: Bearer <token>` on every
  WHIP/WHEP/WS request.
- **`IVSBroadcastClient` (RTMP ingest) is a stub.** AWS's IVS Studio API
  encodes to FLV and pushes over RTMPS to an AWS channel endpoint —
  fundamentally different from LVS's WHIP path. The shim exposes the
  shape so module-level imports work, but calling `startBroadcast()`
  throws. Migrate callers to the `Stage.publish()` flow.
- **No analytics / no simulcast layers.** Plain RTCPeerConnection with
  the LVS-side track config. Add if/when LVS's WHIP layer grows
  simulcast support.

## Development

There is no build step — source under `src/` ships as-is.

- **Unit tests:** `npm test` runs `test/stage-lifecycle.test.js`
  (Node, browser-API mocks, 28 cases).
- **Type contract:** `test/consumer-typecheck.ts` is a tsc-only file that
  validates the `.d.ts` surface against real consumer patterns (VNL
  useHangout, ui-components useHangoutEmbed). Run with any project's tsc:
  `tsc --noEmit --strict --module ESNext --moduleResolution Bundler --lib ES2020,DOM test/consumer-typecheck.ts`
- **Browser smoke test:** open
  [`test/smoke.html`](./test/smoke.html) — see the file for instructions.
