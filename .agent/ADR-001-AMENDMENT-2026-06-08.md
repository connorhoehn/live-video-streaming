# ADR-001 Amendment — ffmpeg input transport correction

**Status:** ACCEPTED 2026-06-08 (autonomous Wave 1.5 — 5-agent verification pass)
**Amends:** `.agent/ADR-001-recording-capture-handshake.md`
**Reason:** The original ADR proposed "ffmpeg via stdin pipe with RFC 4571 framing." Pre-Wave-2.3 verification surfaced this is a dead end at the ffmpeg source-code level.

## What changed

The original ADR-001 picked Option D: mediasoup `DirectTransport` + `consumer.on('rtp')` callbacks + **ffmpeg consuming RFC 4571 length-prefixed RTP from stdin (`-f rtp -i pipe:0`)**.

A 5-agent pre-Wave-2.3 verification pass found:

1. **Agent 1 (ffmpeg pipe feasibility):** `libavformat/rtpdec.c`'s `ff_rtp_parse_packet` accepts ONE pre-demarcated RTP packet per call. There is no byte-stream parser — RFC 4571 framing is parsed by `rtsp.c` exclusively for the `rtsp://` URL scheme, never for `-f rtp -i pipe:0`. No combination of CLI flags reaches a parser path that consumes framed-bytes-on-a-pipe. The only "bypass UDP" approach in upstream ffmpeg is `RTSP_FLAG_CUSTOM_IO` + `AVIOContext` callbacks — a C-API embedding (kevmo314 pattern), not reachable from the `ffmpeg(1)` binary.

2. **Agent 4 (production references):** No public production reference exists for "DirectTransport + framed-pipe-to-ffmpeg" recording. Every shipped mediasoup recording demo (Kurento mediasoup-recording, ethand91, sapientpants, versatica broadcasters/) uses `PlainTransport + UDP`. mediasoup discourse threads attempting DirectTransport+ffmpeg-stdin all hit the same wall and pivoted to writing raw RTP to disk for offline processing. fluent-ffmpeg #719 (now archived) is the cautionary tale: piping raw RTP into ffmpeg returns `Invalid data found when processing input`.

3. **Agent 3 (mediasoup DirectTransport):** Confirmed the `consumer.on('rtp')` API works as expected — buffer is full RTP packet (header+payload+padding), fires only after `resume()` + next producer packet, no replay. RTCP is on the transport (`directTransport.on('rtcp')`), not the consumer. No internal queue grows on pause — pause halts at worker boundary.

4. **Agent 2 (multi-pipe FDs):** `stdio: ['ignore', 'pipe', 'pipe', pipe-3, pipe-4]` + `-i pipe:3 -i pipe:4` works on Node 18+ across macOS + Linux. ffmpeg's `libavformat/file.c` `pipe_open` accepts any open FD. **But this is moot** because ffmpeg can't parse RTP from any pipe FD (per Agent 1).

5. **Agent 5 (pre-flight harness):** Designed the round-trip harness — useful, but the harness itself needs to validate the corrected architecture (UDP loopback), not the dead RFC-4571-pipe path.

## Corrected architecture

**Two-segment hybrid:**

```
mediasoup worker (C++)
  └→ DirectTransport (no UDP)
       └→ consumer.on('rtp', Buffer)  ←──  Node hot path
                                              │
                                              ▼  send via UDP loopback
                                       dgram.createSocket('udp4')
                                              │
                                              ▼ 127.0.0.1:P_v / 127.0.0.1:P_a
                                       ffmpeg (separate process)
                                         -protocol_whitelist file,udp,rtp
                                         -f sdp -i input.sdp
                                         (P_v and P_a are in the SDP m= lines)
                                              │
                                              ▼
                                         output.mp4 with v + a tracks
```

**Key properties:**
- **mediasoup side: no UDP** — DirectTransport gives us packets via callback. The SFU↔Node hop is in-process and race-free.
- **ffmpeg side: UDP loopback (the proven path)** — every working mediasoup demo uses this; ffmpeg's SDP-driven RTP demuxer is the well-tested path; codec metadata + payload type come from the SDP file.
- **Port-bind race mitigated by FD inheritance.** Node opens the UDP listening sockets BEFORE spawning ffmpeg. Sockets are passed to ffmpeg's stdio array (`stdio: [..., listener_v, listener_a]`). The ffmpeg child inherits the already-bound sockets and consumes them via `udp://?fd=N` URLs in the SDP (or via direct args). The kernel reference-counts the socket; Node closes its own copy after spawn. No race window exists between "port-released" and "ffmpeg-bound" because the port is held continuously from Node's `bind()` through ffmpeg's `recvfrom()`.

**Why this isn't a "revert to the old broken path":**
- The OLD bug was mediasoup-worker (C++) sending UDP to a port that ffmpeg might not have bound yet, because the SFU-side `reserveFreeUdpPort` released the placeholder socket BEFORE ffmpeg spawned.
- In the NEW design Node is the SENDER (not mediasoup), and Node holds the ffmpeg's bound socket continuously via FD inheritance. No port reservation dance.

## Updated module shape

`src/recording/DirectConsumerToFfmpeg.js` (Wave 2.2 shipped wrong):

**Old (RFC 4571 to stdin — DEAD):**
```js
consumer.on('rtp', (pkt) => {
  reorderBuffer.push(pkt);
  while ((p = reorderBuffer.pop())) {
    ffmpegStdin.write(<2-byte BE length>);
    ffmpegStdin.write(p);
  }
});
```

**New (UDP loopback):**
```js
class DirectConsumerToUdp {
  constructor({ consumer, sendSocket, destPort, destHost='127.0.0.1', reorderBuffer, onEvent }) { ... }
  start() {
    this._consumer.on('rtp', (pkt) => {
      this._reorder.push(pkt);
      while ((p = this._reorder.pop())) {
        this._sendSocket.send(p, this._destPort, this._destHost);
      }
    });
  }
}
```

The reorder buffer stays unchanged — still useful because RTP arrives out-of-order over the DirectTransport event boundary. The backpressure story is different (UDP doesn't backpressure — packets are silently dropped if the receiver's buffer is full); we lean on `consumer.pause()` driven by reorder-buffer fill level instead of stdin drain events.

## Updated Wave 2 plan

| Sub-wave | Status | Change |
|---|---|---|
| 2.1 RtpReorderBuffer | ✅ shipped (3357247) | UNCHANGED — module is correct |
| 2.2 DirectConsumerToFfmpeg | ⚠️ REWRITE — was RFC 4571 stdin, now UDP loopback + FD inheritance | Rename to `DirectConsumerToUdp`; rewrite tests |
| 2.2.5 NEW | UDP listener FD-inheritance helper (~50 LOC) | Open dgram socket, hand FD to ffmpeg via stdio |
| 2.3 RecordingManager surgery | Plan unchanged at the structural level | Calls the corrected modules; SDP shape matches mediasoup-demo precedent |
| 2.4-2.7 | Plan unchanged | Same metrics/handlers/cap/test |

## Pre-flight test (revised)

Replaces the originally-sketched `wave2-preflight.js`:

```js
// Verify the corrected architecture end-to-end.
// 1. mediasoup DirectTransport consumer fires consumer.on('rtp') for synthetic producer
// 2. Node forwards each packet via dgram.send() to 127.0.0.1:P
// 3. ffmpeg listens on P (via FD-inherited socket OR plain bind) and produces playable mp4
//
// Verify with ffprobe: 2 streams, non-zero duration, non-zero packet count per stream.
```

The fixture script generates VP8 + Opus RTP from a `test.mp4` (using `ffmpeg -f rtp` once into pcap-like .rtp files), then the harness replays them through the synthetic side.

## What stays from the original ADR

- Cross-cutting constraints #1-#10 (in-flight Redis state, routerClosed handler, leg cap, transcription-aware GC, sizeLimit emptyDir, S3 multipart, sidecar annotation, required metrics, record.path convention)
- Wave 3/4/5 plan (channel profiles, contract typing, plugin pipeline)
- The choice of DirectTransport over PlainTransport for the SFU→Node hop
- The decision to deprecate the single-stream legacy path

## What MUST be re-derived

- DirectConsumerToFfmpeg test fixtures (rewrite as UDP-listener mocks)
- Pre-flight test script (revised harness)
- One open question: does Node `dgram` `send()` provide enough backpressure signaling that we can drive `consumer.pause()` cleanly? Likely answer: monitor reorder-buffer fill level, not the send socket. Wave 2.2 rewrite settles this.

## References

- Agent 1 (ffmpeg pipe research): unambiguous "no" with citations to `libavformat/rtpdec.c`, `rtsp.c`, `libavformat/file.c`, `rtpproto.c`
- Agent 4 (production survey): https://mediasoup.discourse.group/t/help-with-directtransport-to-capture-rtp-packets-to-a-file/5296, https://github.com/Kurento/mediasoup-demos/tree/master/mediasoup-recording, https://github.com/fluent-ffmpeg/node-fluent-ffmpeg/issues/719
- Agent 3 (mediasoup): `/Users/dev/Projects/live-video-streaming/node_modules/mediasoup/node/lib/{DirectTransport,Consumer,Router,Transport}.js`
