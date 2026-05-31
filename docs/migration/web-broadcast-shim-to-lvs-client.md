# Migrating from `@local-ivs/web-broadcast` to `@connorhoehn/lvs-client`

`@local-ivs/web-broadcast` (the AWS-IVS-shaped browser shim under
`web-broadcast-shim/`) is deprecated. New code should use the LVS-native
`@connorhoehn/lvs-client` SDK under `packages/lvs-client/`.

This guide is the side-by-side migration recipe. Removal of the old
shim is tracked in hub#1190.

## TL;DR

| Old (`web-broadcast-shim`)     | New (`lvs-client`)                      |
|--------------------------------|-----------------------------------------|
| `new Stage(token, strategy)`   | `new LvsClient({ endpoint, token })`    |
| `stage.join({ endpoint })`     | `client.connect()`                      |
| `stage.publish(MediaStream)`   | `client.publishCamera({ audio, video })` |
| `stage.leave()`                | `client.leave()`                        |
| Strategy callbacks             | Direct event listeners                  |
| `StageEvents.STAGE_PARTICIPANT_JOINED` | `participantJoined` event       |
| `StageEvents.STAGE_PARTICIPANT_PUBLISHED` | `trackPublished` event       |
| `StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL` | `audioLevelChanged` event   |
| Participant id may be `alice:screen` | `participant.id === 'alice'`; `track.kind === 'screen'` |
| `RTCPeerConnection.getStats()` not exposed | `track.getStats()` returns `RTCStatsReport` |

## Why migrate

1. **Native API surface.** No AWS Stages emulation — the SDK names match
   the LVS data model.
2. **`:screen` suffix is gone from the public surface.** Screen-share
   tracks attach to the SAME participant as the publisher; consumers
   filter `participant.tracks` by `track.kind === 'screen'`.
3. **Typed.** Full TypeScript types ship from `packages/lvs-client/src/index.d.ts`.
4. **Direct `getStats()`.** Per-track `track.getStats(): Promise<RTCStatsReport>`
   forwards to the underlying peer connection, no polling/throttling shim.

## Step 1 — Update the import

```diff
- import { Stage, LocalStageStream, StageEvents } from '@local-ivs/web-broadcast';
+ import { LvsClient } from '@connorhoehn/lvs-client';
```

## Step 2 — Replace `new Stage(...)` + `stage.join(...)`

### Before

```js
const stage = new Stage(token, {
  shouldPublishParticipant: () => true,
  shouldSubscribeToParticipant: () => 'audio-video',
  stageStreamsToPublish: () => [new LocalStageStream(camTrack), new LocalStageStream(micTrack)],
});
await stage.join({ endpoint: 'https://cluster.example' });
```

### After

```js
const client = new LvsClient({
  endpoint: 'https://cluster.example',
  token,
});
await client.connect();
await client.publishCamera({ audio: micTrack, video: camTrack });
```

Notes:
- The Stage `strategy` callbacks are replaced by direct method calls
  (`publishCamera`, `publishScreenShare`).
- `LvsClient` auto-subscribes to remote producers by default. Disable
  with `autoSubscribe: false` if you want manual control.

## Step 3 — Replace event listeners

### Before

```js
stage.on(StageEvents.STAGE_PARTICIPANT_JOINED, (p) => { /* ... */ });
stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED, (p, streams) => {
  const [stream] = streams;
  videoEl.srcObject = stream;
});
stage.on(StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL, (p, level) => { /* ... */ });
```

### After

```js
client.on('participantJoined', ({ participant }) => { /* ... */ });
client.on('trackPublished', ({ participant, track }) => {
  if (track.kind === 'video') {
    videoEl.srcObject = new MediaStream([track.mediaStreamTrack]);
  }
});
client.on('audioLevelChanged', ({ participant, audioLevel }) => { /* ... */ });
```

## Step 4 — Replace screen-share handling

The old shim required consumers to special-case the `:screen` suffix
because the SFU's wire protocol uses `<basePid>:screen` for the
screen-share producer. The new SDK normalizes that away — consumers
work with a single `LvsParticipant` per HUMAN identity:

### Before

```js
// Participants showed up as both 'alice' and 'alice:screen'; consumers
// had to dedupe and re-attach screen tracks manually.
stage.on(StageEvents.STAGE_PARTICIPANT_JOINED, (p) => {
  if (p.id.endsWith(':screen')) {
    addScreenTile(p.id.slice(0, -':screen'.length));
  } else {
    addCameraTile(p.id);
  }
});
```

### After

```js
client.on('participantJoined', ({ participant }) => {
  addCameraTile(participant.id);
});
client.on('trackPublished', ({ participant, track }) => {
  if (track.kind === 'screen') {
    addScreenTileFor(participant.id);  // SAME participant.id as camera
  }
});
```

Local publish is symmetrical:

```js
// Before:
stage.publish(new MediaStream([screenTrack])); // implicit; consumers tracked the :screen identity

// After:
await client.publishScreenShare({ video: screenTrack });
// client.localParticipant.tracks now contains both camera + screen.
```

## Step 5 — Replace stats access

### Before

```js
// No public API. Consumers reached into private fields:
const pc = stage._subscribers.get(pid).pc;
const stats = await pc.getStats();
```

### After

```js
const track = participant.getTrack('video');
const stats = await track.getStats(); // RTCStatsReport
stats.forEach((s) => { /* ... */ });
```

## Step 6 — Replace `unpublish` / `leave`

```diff
- await stage.unpublish();
- await stage.leave();
+ await client.unpublishCamera();
+ await client.unpublishScreenShare();
+ await client.leave();
+ client.destroy();
```

`client.destroy()` is the final-state teardown — drops listeners and
prevents reuse.

## Suppressing the deprecation warning

The shim emits a one-shot `console.warn` on first import. To silence
it during a migration window:

- Node: `LVS_SUPPRESS_SHIM_DEPRECATION=1`
- Browser: `globalThis.LVS_SUPPRESS_SHIM_DEPRECATION = true;` before
  importing the shim.

## When the shim goes away

Removal is tracked in hub#1190 and gated on:
1. Gateway adoption of `@connorhoehn/lvs-client` (hub#1179 follow-up).
2. OrgIQ adoption (separate follow-up).
3. One full minor passing with the deprecation warning live, no new
   issues filed.

Once those are met, the `web-broadcast-shim/` directory and the
`G1 Web Broadcast SDK shim` matrix row in ROADMAP.md are removed.
