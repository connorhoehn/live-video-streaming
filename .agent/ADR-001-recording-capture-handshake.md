# ADR-001 — Recording Capture Handshake v2

**Status:** ACCEPTED 2026-06-08
**Wave:** Recording Pipeline V2 — Wave 1 (Design) of 5
**Decided by:** Autonomous multi-agent synthesis (10 sonnet agents)
**Supersedes:** Current `PlainTransport` + `reserveFreeUdpPort` + ffmpeg-via-UDP-loopback architecture
**Wave 2 entry:** This document is the buildable spec.

## Context

Recording in dev fails: ffmpeg's RTP demuxer logs `RTP: missed 15974 packets` for the full duration of a call and never receives a single playable frame. Recordings finalize with `zero playable tracks; pruning`.

The root cause is a TOCTOU race between three operations:

1. `reserveFreeUdpPort()` opens a placeholder dgram socket on a free `127.0.0.1:N`.
2. `RecordingManager` creates a mediasoup `PlainTransport` with `comedia:false` and calls `transport.connect({ ip:'127.0.0.1', port:N })` — mediasoup will now send RTP to `N`.
3. The reservation socket is released immediately before `spawn('ffmpeg')`, leaving `N` unbound.
4. ffmpeg child must re-bind `N` before mediasoup's first RTP packet arrives.
5. The first-RTP gate's 50ms consumer-resume timer fires; mediasoup begins forwarding to `N`.

When step 4 loses the race, every RTP packet hits a closed port. ffmpeg's `recvfrom()` returns no data; the consumer trace event never fires; the first-RTP gate times out at 8s; the leg is pruned; `tracks[]` is empty; the entire recording is discarded.

Every patch on top of this — the 200ms blind setTimeout, the `_quotaDecremented` retry, the `incRecordingSilentEmpty` counter — is a symptom of the same race. It cannot be closed by tightening timing because the race is structural: we are pre-declaring a port that doesn't exist yet.

## Decision

**Adopt mediasoup `DirectTransport` + `consumer.on('rtp', ...)` callback + ffmpeg via stdin pipe.**

`DirectTransport` (mediasoup 3.6.13+, [announcement](https://mediasoup.discourse.group/t/mediasoup-3-6-13-released-with-the-ability-to-produce-consume-rtp-rtcp-packets-from-into-node-js/1459)) forwards RTP/RTCP packets directly from the mediasoup worker into Node.js as `Buffer` events. **There is no UDP socket between the SFU and the consumer.** Consequently there is no port to reserve, no race window, and no loopback dependence.

The new flow per leg:

```
DirectTransport.consume({ producerId })
  └→ consumer.on('rtp', (rtpPacket: Buffer) => {
       reorderBuffer.push(rtpPacket)
       while ((p = reorderBuffer.pop())) ffmpegProc.stdin.write(p)
     })

ffmpeg child:
  -f rtp -i pipe:0 -protocol_whitelist pipe,file ... output.mp4
```

ffmpeg becomes a pure stdin-to-container transformer. The SDP that describes payload type / codec is passed via a second pipe or written to a temp file.

### Why this dominates the other three options

| | Option A — FD inheritance | Option B — comedia+probe | Option C — supervisor | **Option D — DirectTransport** |
|---|---|---|---|---|
| UDP loopback required | yes | yes | yes | **no** |
| Port reservation needed | no (FD passed via stdio) | no (auto-learned) | yes (handed to supervisor) | **no** |
| Subprocess race | eliminated | eliminated | eliminated | **structurally impossible** |
| Cross-platform fragility | ffmpeg `?fd=N` is poorly-documented | ffmpeg-as-sender SDP shape | custom binary per arch | **none — Node event** |
| Per-track callbacks (future captions, sentiment) | wasted work | wasted work | wasted work | **same primitive reusable** |
| Mesh-sidecar UDP interception risk | applies | applies | unix-socket dodges it | **no loopback to intercept** |
| LOC delta in RecordingManager | ~60 | ~40 | ~80 + new binary | ~80 (incl. reorder buffer) |
| Test surface | UDP mock | UDP mock + probe | binary + signal mock | **mock `consumer.on('rtp')`** |

The clinching consideration: **future extension points** (live captions, low-latency clip extraction, in-call summarization, sentiment) all want raw RTP packets in Node. DirectTransport gives a single primitive that serves recording AND every future post-processing consumer. The other three options are recording-only band-aids.

### Industry precedent

- **LiveKit Egress** (track path): uses the LiveKit Go SDK to join as a participant; RTP arrives via `RemoteTrack` callbacks; pushed into a GStreamer `appsrc` element in-process. Same shape as Option D, different language.
- **Pion `OnTrack`** (ion-avp, save-to-webm example): the canonical Pion pattern is in-process RTP → container muxer with no subprocess.
- **mediasoup-recording demo (Kurento)**: still uses `PlainTransport` + ffmpeg over UDP. Demo-grade; not battle-tested at scale.

The mature ecosystem has converged on in-process RTP callbacks. We are catching up.

## Cross-cutting constraints (baked in for Wave 2)

These are MANDATORY in Wave 2's implementation regardless of architecture. Agent 10 surfaced them; ADR-001 ratifies them.

1. **In-flight session state in Redis at startRecording** — `{ arn, recordingId, nodeId, startedAt, status:'in-flight' }`. Prerequisite for any future resumability, even without resumption being implemented today.
2. **`router.observer.on('routerClosed')` → clean stopRecording** — mediasoup worker crash must trigger SIGTERM-to-ffmpeg + finalize attempt, not silently break recordings.
3. **Per-pod leg cap via `LVS_MAX_RECORDING_LEGS`** — enforced in `startRecording()` + `_admitLegConsumers()`. Returns `RECORDING_CAP_EXCEEDED` so channel-router can redirect.
4. **GC transcription-aware** — `RecordingGc` checks `record.transcriptStatus` before TTL delete. Add `TRANSCRIPTION_PRESERVE_DAYS` env override.
5. **terminationGracePeriodSeconds: 45** retained (5 preStop + 20 drain + 8 teardown + 12 buffer). DirectTransport simplifies the teardown path; the budget covers it.
6. **`emptyDir` with `sizeLimit`** required in k8s production overlays. Default unbounded `emptyDir` can exhaust node disk.
7. **`@aws-sdk/lib-storage` Upload (multipart)** for objects >100MB in `S3Backend`. Required for long-form recordings.
8. **Pod annotation `sidecar.istio.io/inject:"false"`** if mesh present — though DirectTransport makes this moot for the recording path specifically, it still applies to WebRTC ICE.
9. **Required SRE metrics:**
   - `sfu_recording_active` (gauge, per-leg) — existing
   - `sfu_recording_finalize_seconds` (histogram, labeled `outcome`,`destination`) — existing
   - `sfu_recording_ffmpeg_exit_total` (counter, labeled `exit_code`,`signal`) — existing
   - `lvs_recording_silent_empty_total` (counter) — existing
   - **NEW** `sfu_recording_rtp_gap_ms` (histogram) — time between consecutive RTP packets per leg; alerts on mid-recording loss
   - **NEW** `sfu_recording_reorder_drops_total` (counter) — packets dropped by the new reorder buffer (out of window)
10. **`record.path` directory convention preserved** — GC compatibility.

## Implementation outline (Wave 2 entry)

### Module structure

```
src/recording/
  RecordingManager.js                 — orchestrator (rewrites _admitLegConsumers + _startLegFfmpeg)
  RtpReorderBuffer.js                 — NEW. seq-numbered ring buffer, configurable maxLate window
  DirectConsumerToFfmpeg.js           — NEW. wires consumer.on('rtp') → ffmpeg.stdin with backpressure
  recording-redis-state.js            — NEW. in-flight state persistence (cross-cutting #1)
  recording-leg-cap.js                — NEW. cap enforcement (cross-cutting #3)
src/observability/
  metrics.js                          — add sfu_recording_rtp_gap_ms + sfu_recording_reorder_drops_total
```

### RtpReorderBuffer contract

```typescript
class RtpReorderBuffer {
  constructor(opts: { maxLate?: number /* default 32 */, onDrop?: (pkt) => void });
  push(rtpPacket: Buffer): void;          // O(log n) into a min-heap keyed on sequence
  pop(): Buffer | null;                   // returns next in-order packet, null if head not yet contiguous
  flush(): Buffer[];                      // drain remaining on shutdown
  stats(): { pushed, popped, dropped, inFlight };
}
```

Sequence number wraps at 16 bits. The buffer maintains a moving "expected next" counter; packets arriving with seq >= expected+maxLate are accepted but signal a discontinuity (mark for keyframe request); packets arriving with seq < expected are dropped + counter-incremented.

### DirectConsumerToFfmpeg contract

```typescript
class DirectConsumerToFfmpeg {
  constructor(opts: {
    consumer: mediasoup.Consumer,
    ffmpegStdin: Writable,
    reorderBuffer: RtpReorderBuffer,
    onMetric: (event: 'rtp' | 'gap' | 'backpressure') => void,
  });
  start(): void;                          // attaches consumer listener
  stop(): Promise<void>;                  // flushes reorder buffer, closes stdin
}
```

Handles backpressure: if `ffmpegStdin.write()` returns false → `consumer.pause()` → wait for `'drain'` → `consumer.resume()`. mediasoup's `pause()` halts forwarding at the worker boundary, not just the Node side; this is the correct backpressure primitive.

### RecordingManager rewrites

`_admitLegConsumers` swaps `createPlainTransport` for `createDirectTransport`. No port reservation. No `transport.connect()`. Consumer paused state unchanged (we still gate-arm to detect first RTP via the consumer's event, but the gate is now event-driven rather than timer-driven).

`_startLegFfmpeg` swaps the `udp://127.0.0.1:N` input for `-f rtp -i pipe:0`. The SDP describing codec/payload-type is piped via stdin OR written to a tmp file with `-i file.sdp` + `-protocol_whitelist file,pipe`.

`buildSdp()` simplifies — the port numbers in `m=` lines become a placeholder (e.g., `m=video 5004`) since RTP arrives via stdin, not UDP. ffmpeg only uses the SDP for codec metadata.

### First-RTP gate (event-driven)

Replace the consumer trace-event approach with the simpler `RtpReorderBuffer.stats().pushed > 0` check evaluated every 200ms during the gate window. Times out at 8s same as today, but the signal is now disk-truth (packets actually arrived) rather than mediasoup trace-event.

Bonus: if RTP arrives but the codec is unsupported, ffmpeg's stderr surfaces the error in seconds, vs today's 8-second silent timeout.

## Migration

- **Single-stream legacy path (`recording_00000.mp4`):** Deprecated. Wave 2 removes it. All recordings use per-peer mode with DirectTransport.
- **Existing on-disk recordings (pre-Wave-2):** Unchanged. Already played back via the existing segments endpoint.
- **Channel `recordingConfiguration.composePerPeer`:** Becomes implicit (always-on per-peer in Wave 2). Wave 3 introduces `recordingProfile` enum which subsumes this flag.
- **Mediasoup version pin:** Verify >= 3.6.13. If lower, bump in Wave 2 Pre-flight.

## Consequences

### Positive

- **Port race eliminated structurally** (no port exists)
- **Mesh-sidecar UDP interception** can't affect recording (no UDP)
- **Multi-process supervision surface** reduced (no port-reservation lifecycle)
- **Test surface** improved (mock `consumer.on('rtp')` events as Buffer fixtures)
- **Same primitive serves Wave 5 plugins** (captions, sentiment, low-latency clips)
- **Disk-truth observability** (`sfu_recording_reorder_drops_total` exposes RTP loss mid-call)

### Negative

- **New ~250 LOC of Node-side RTP plumbing** (RtpReorderBuffer + DirectConsumerToFfmpeg + tests)
- **mediasoup `DirectTransport` less battle-tested in our codebase** than PlainTransport
- **Stdin backpressure handling** is a new concern; bugs here would manifest as recording stalls
- **No FD-inheritance fallback path** — if DirectTransport has a latent bug, we have nowhere to fall back without re-architecting again

### Neutral

- ffmpeg still in the loop (for codec + container)
- Per-peer is the only supported mode
- Wave 2's test fixture (synthetic RTP source) becomes part of the test suite for Wave 5+

## Open questions deferred to Wave 2 build

1. **Codec passthrough vs transcode** — today's ffmpeg is `libx264 -preset ultrafast`. With DirectTransport we could use `-c copy` if browsers send H.264 directly. VP8 packets need to land in WebM, not MP4 with passthrough. Decision deferred to per-codec config matrix in Wave 2.
2. **Reorder buffer size** — `maxLate=32` is the LiveKit/Pion default. Wave 2 should benchmark + tune.
3. **DirectTransport per-leg vs per-channel** — one transport per leg (matches today) or one transport per channel with multiple consumers (slight resource savings). Wave 2 to decide based on mediasoup transport-count limits.

## References

- mediasoup 3.6.13 DirectTransport: https://mediasoup.discourse.group/t/mediasoup-3-6-13-released-with-the-ability-to-produce-consume-rtp-rtcp-packets-from-into-node-js/1459
- mediasoup DirectTransport jitter clarification: https://mediasoup.discourse.group/t/help-for-clarification-on-direct-plain-transports-and-jitter-buffer/2939
- LiveKit Egress source: https://github.com/livekit/egress
- Pion save-to-webm example: https://github.com/pion/example-webrtc-applications/tree/master/save-to-webm
- ion-avp WebmSaver: https://github.com/ionorg/ion-avp
- Galène diskwriter: https://github.com/jech/galene/blob/master/diskwriter/diskwriter.go
- Janus recording docs: https://janus.conf.meetecho.com/docs/recordings.html
