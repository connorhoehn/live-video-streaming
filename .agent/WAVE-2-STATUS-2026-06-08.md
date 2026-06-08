# Wave 2 — Status checkpoint 2026-06-08

**Wave 1 (Design):** SHIPPED. See `.agent/ADR-001-recording-capture-handshake.md`. Synthesized from 10-agent fan-out. Decision: replace PlainTransport+UDP+ffmpeg-child-bind with mediasoup `DirectTransport` + `consumer.on('rtp')` callbacks + ffmpeg via stdin pipe.

**Wave 2 (Build):** IN PROGRESS. Sub-tasks 2.0-2.2 complete. Remaining: 2.3-2.7.

## Done

| Sub-wave | Output | Commit |
|---|---|---|
| 2.0 Preflight | mediasoup 3.20.0 installed, DirectTransport API present | — |
| 2.1 RtpReorderBuffer | `src/recording/RtpReorderBuffer.js` + `test/recording/RtpReorderBuffer.test.js` (14/14 pass) | `3357247` |
| 2.2 DirectConsumerToFfmpeg | `src/recording/DirectConsumerToFfmpeg.js` + tests (8/8 pass) | `3357247` |

## Remaining

| Sub-wave | Scope | Risk |
|---|---|---|
| 2.3 RecordingManager surgery | Replace `_admitLegConsumers` PlainTransport+reserveFreeUdpPort with `createDirectTransport`. Replace `_startLegFfmpeg` UDP input with stdin pipe. Deprecate single-stream legacy path. | **HIGH** — RecordingManager is ~3500 LOC; surgery touches hot paths. Needs careful testing. |
| 2.4 SRE metrics | Add `sfu_recording_rtp_gap_ms` histogram + `sfu_recording_reorder_drops_total` counter to `src/observability/metrics.js`. Wire to `DirectConsumerToFfmpeg.onEvent`. | LOW |
| 2.5 `routerClosed` handler | `router.observer.on('routerClosed')` → `stopRecording` for affected channels (ADR cross-cutting #2). | LOW |
| 2.6 Leg cap + Redis state | `LVS_MAX_RECORDING_LEGS` enforcement + in-flight session row at startRecording (ADR cross-cutting #1, #3). | MEDIUM |
| 2.7 Integration test | Synthetic RTP fixture exercising DirectTransport→reorder→ffmpeg→mp4 without real WebRTC. | MEDIUM |

## Plan-of-attack for Wave 2.3 (when picked up)

Read these sections of `src/recording/RecordingManager.js` first:

1. **Lines 425-460** — `startRecording` entry, channel config read, `composePerPeer` branch
2. **Lines 528-625** — single-stream `startSingleRecording` (legacy path; will be deleted)
3. **Lines 1554-1800** — `_startPerPeerRecording` + `_admitLegConsumers` (the per-peer entry)
4. **Lines 1686-1800** — `_admitLegConsumers` PlainTransport setup + reservation release
5. **Lines 1791-1830** — `_startLegFfmpeg` spawn block
6. **Lines 2132-2210** — `armFirstRtpGate` + `promoteAdmission` (the gate logic that gets replaced)

Required structural changes:

```js
// _admitLegConsumers — OLD shape (lines 1686-1800 approx)
const reservation = await reserveFreeUdpPort();
const videoTransport = await router.createPlainTransport({
  listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
  rtcpMux: true, comedia: false,
});
await videoTransport.connect({ ip: '127.0.0.1', port: reservation.port });
const videoConsumer = await videoTransport.consume({ producerId, paused: true });

// _admitLegConsumers — NEW shape
const videoTransport = await router.createDirectTransport();
const videoConsumer = await videoTransport.consume({ producerId, paused: false });
// No port reservation, no transport.connect — DirectTransport has no UDP layer
```

```js
// _startLegFfmpeg — OLD shape (lines 1791-1830)
ffmpegArgs.push('-protocol_whitelist', 'file,udp,rtp', '-i', sdpPath);
const proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

// _startLegFfmpeg — NEW shape
ffmpegArgs.push('-protocol_whitelist', 'pipe,file', '-f', 'rtp', '-i', 'pipe:0');
const proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
const bridge = new DirectConsumerToFfmpeg({
  consumer: videoConsumer, ffmpegStdin: proc.stdin,
  onEvent: (ev, detail) => metrics.observeRecordingEvent(ev, { arn, legId, ...detail }),
});
bridge.start();
// audioConsumer goes to a SEPARATE ffmpeg input — or we mux audio+video
// into the same stdin via interleaved length-prefixed frames. The SDP needs
// to describe both streams in `m=` lines so ffmpeg knows the codecs.
```

**Critical decision deferred to Wave 2.3 build:** does ONE ffmpeg get both audio+video via interleaved framed packets on the same stdin, or do we spawn TWO ffmpeg processes (one per kind) and merge later? The mediasoup `DirectTransport` is a single transport per consumer, but ffmpeg's `-f rtp -i pipe:0` may not handle multiplexed codecs cleanly on one pipe. Likely answer: one ffmpeg per leg with TWO `DirectConsumerToFfmpeg` bridges sharing one stdin via separate length-prefixed lanes — but this needs verification against ffmpeg's pipe demuxer behavior. The simpler answer: one DirectTransport per kind (video, audio), one ffmpeg per leg with two inputs `-i pipe:3 -i pipe:4` via Node's stdio inheritance for fd 3 + fd 4.

Recommend the simpler answer. Pass two pipe FDs via the spawn `stdio` array.

## Pre-flight check before Wave 2.3

Run a small mediasoup test script to verify DirectTransport + consumer.on('rtp') actually fires under the installed mediasoup 3.20.0 in this codebase. The DirectTransport API has stable surface area but the event timing varies by router state, and we want to know if the consumer needs an explicit `requestKeyFrame()` to start the flow.

```js
// scripts/test-directtransport-rtp.js (run from repo root)
const mediasoup = require('mediasoup');
(async () => {
  const worker = await mediasoup.createWorker();
  const router = await worker.createRouter({
    mediaCodecs: [
      { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
      { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
    ],
  });
  // ... create plainTransport + producer that injects raw RTP from
  //     scripts/synthetic-rtp-fixture.js, then create DirectTransport
  //     + consumer, attach 'rtp' listener, verify packets arrive.
})();
```

Don't ship Wave 2.3 without this pre-flight passing.

## Cross-cutting that MUST land somewhere in Wave 2

From ADR-001 cross-cutting concerns:

- [ ] `LVS_MAX_RECORDING_LEGS` cap (2.6)
- [ ] In-flight Redis session state at startRecording (2.6)
- [ ] `router.observer.on('routerClosed')` handler (2.5)
- [ ] `sfu_recording_rtp_gap_ms` + `sfu_recording_reorder_drops_total` metrics (2.4)
- [ ] terminationGracePeriodSeconds: 45 in k8s manifests (verify, already correct)
- [ ] `emptyDir` `sizeLimit` (k8s overlays, may defer to Wave 4)
- [ ] `@aws-sdk/lib-storage` Upload for >100MB (defer to Wave 2 stretch)
- [ ] Pod annotation `sidecar.istio.io/inject:"false"` (k8s overlays, may defer)

## Wave 3-5 untouched

Wave 3 (channel recording profiles), Wave 4 (contract hardening), Wave 5 (plugin pipeline) all wait for Wave 2 completion. Wave 4 can technically run in parallel with Wave 3 — they touch different surfaces.

## Memory state

`memory/transcription_pipeline.md` documents the pre-V2 transcription pipeline (the original 4-phase ship). When Wave 2 lands, that doc needs an update noting the per-peer recording capture is now via DirectTransport not PlainTransport — but the transcription worker's interface is unchanged (it still reads per-peer mp4s from the segments endpoint).
