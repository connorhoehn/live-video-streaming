# Inverted-Parameter Audit — 2026-06-13

## 1. Methodology

Triggered by the DTLS role inversion fixed in `f161753` (WHIP `a=setup:actpass` was mapped to
`role='server'` when `transport.connect()` expects the **remote** peer's role, not the local role).
Audited all call sites of `transport.connect`, every `dtlsParameters` / `setup` / direction
attribute in SDP generation, the mesh-pipe handshake's source/destination role assignment, and
the WebSocket signalling paths that pass transport parameters between SFU and clients. Read all
relevant source files without modifying any code. Grep patterns used: `transport.connect`,
`dtlsParameters`, `dtlsRole`, `sendonly`, `recvonly`, `direction`, `remoteProducerId`,
`sourceNodeId`, `Bearer`, `streamKey`, and all `parseOffer` / `buildAnswer` call sites.

---

## 2. Findings Table

| # | File:line | Snippet | Severity | Confidence | Fix sketch |
|---|-----------|---------|----------|------------|------------|
| F1 | `src/websocket/events/callEvents.js:362,368` | `dtlsParameters: producerTransport.dtlsParameters` emitted in `call.transport-created` event | **likely-bug** | high | The SFU's LOCAL `dtlsParameters` (before `connect()`) are sent to the browser. The browser should respond with **its own** `dtlsParameters` via `call.connect-transport`. If any legacy client mistakenly echoes these same parameters back, `connectTransport()` is called with OUR own fingerprint/role — which is the same inversion class as `f161753`. |
| F2 | `src/whip/sdpUtils.js:313,444` | `setup: dtlsParameters.role === 'client' ? 'active' : 'passive'` inside `buildAnswer` — `dtlsParameters` here is `transport.dtlsParameters` (LOCAL) | looks-fine | high | After `transport.connect({dtlsParameters: {role: 'client'}})` mediasoup's own role becomes server, so `transport.dtlsParameters.role` becomes `'server'`, and the answer emits `setup: 'passive'` — correct. Confirmed by `f161753` pcap analysis and post-fix test suite. |
| F3 | `src/whip/sdpUtils.js:841-842` (WHEP) | `answerSdp.replace(/a=recvonly/g, 'a=sendonly')` — WHEP answer flips SFU WHIP answer directions | looks-fine | high | `buildAnswer` hard-codes `direction: 'recvonly'` (SFU receives from publisher). WHEP answer needs `sendonly` (SFU sends to subscriber). The regex flip is correct but fragile — a future refactor that changes `buildAnswer` semantics could break this silently. Consider a `direction` parameter to `buildAnswer` instead. |
| F4 | `src/taps/TapManager.js:116` | `a=recvonly` in `buildSdp` passed to ffmpeg | looks-fine | high | The SFU is the sender (PlainTransport → ffmpeg UDP socket). The SDP is handed to ffmpeg as the RECEIVER'S SDP for its RTP sink. `a=recvonly` is correct from ffmpeg's perspective. PlainTransport sends without DTLS, so no role/setup confusion. |
| F5 | `src/taps/TapManager.js:174` | `a=sendonly` in `buildWhipOfferSdp` — outbound tap via WHIP push | looks-fine | high | The SFU is sending to an external WHIP sink. The offer has `a=sendonly` (SFU sends), and the answer from the sink will have `a=recvonly`. Correct direction framing for the RFC 9725 outbound WHIP push pattern. |
| F6 | `src/mesh/MeshPipeManager.js:434-464` | `handleHandshake` receives `{sourceNodeId, ip, port}` and connects `local` transport to `{ip, port}` from the INITIATING node | looks-fine | medium | The responding pod correctly connects its pipe transport to the **initiating** pod's `{ip, port}`. The initiator then connects its pipe transport to the **responder's** returned `{ip, port}`. Both sides are connecting to the other's UDP tuple — semantics are correct. |
| F7 | `src/mesh/MeshPipeManager.js:639-661` | `id: pipeConsumer.id` sent as `remoteProducerId` in fan-out RPC; receiving side calls `handleRemoteProduce` which creates a pipe producer with that id | possibly-wrong | medium | The field name `id` in the RPC payload is the CONSUMER's id on the initiating node, but the receiving node calls `transport.produce({id})` — in mediasoup `transport.produce()` the `id` field is the producer's desired id, NOT the consumer's id. This is standard mediasoup pipe fan-out (the consumer id becomes the produce id to allow trace back), but the log line labels it `remoteProducerId` while the field key is just `id`, which is ambiguous. Low runtime risk since mediasoup documents this pattern. |
| F8 | `src/api/channels/index.js:41-56` | WHIP auth accepts `Bearer <streamKey>` OR `Bearer <adminToken>` | looks-fine | high | Both paths set `req.channel` / `req.authMode` before calling `next()`. WHEP has separate auth from WHIP; they share `bearerAuthFactory` but on different routes with different role requirements. No cross-contamination. |
| F9 | `src/api/channels/whep.js:565` | `connectTransport(tInfo.id, dtlsParameters)` where `dtlsParameters` came from WHEP offer (subscriber) | looks-fine | high | WHEP offer is `recvonly`; its `a=setup:actpass` → `dtlsRoleFromOffer('actpass')` → `role='client'` — same correct mapping as WHIP. The WHEP and WHIP code paths share the same `parseOffer` / `extractDtlsParameters` / `dtlsRoleFromOffer` functions, so the fix in `f161753` covers both. |
| F10 | `src/websocket/events/webrtcEvents.js:55` | `dtlsParameters: transport.dtlsParameters` in `create-transport` callback | possibly-wrong | medium | Same class as F1: SFU emits its own local `dtlsParameters` to the browser client. The client must respond with its own parameters in `connect-transport`. If a client echoes these back (e.g. a buggy SDK or test harness), `connect()` receives the SFU's own fingerprints, which would constitute a self-connect. Not exploitable for auth bypass but would break DTLS. The WHIP/WHEP paths avoid this issue by parsing `dtlsParameters` directly from the SDP offer; the WS path relies on the client to do the right thing. |

---

## 3. Top-3 Most-Likely-Bug Findings

### Finding F1 — `callEvents.js` sends SFU's own `dtlsParameters` to browser (LIKELY-BUG, HIGH)

**Location:** `src/websocket/events/callEvents.js:356-370` — `setupCallMedia` emits both
`producerTransport.dtlsParameters` and `consumerTransport.dtlsParameters` as part of the
`call.transport-created` socket event.

**The issue:** `transport.dtlsParameters` on a freshly-created mediasoup WebRtcTransport is the
**SFU's own local** DTLS fingerprint + a role of `'auto'` (mediasoup hasn't negotiated yet).
The browser client is expected to receive these, and then — via the `call.connect-transport`
socket event — send BACK its own DTLS parameters. However, the wire format is subtle: if the
browser's SDK is confused and echoes the server-issued parameters, `connectTransport()` at line
242 is called with the SFU's own fingerprint. This is a structurally different bug from
`f161753` (role inversion) but is in the same inversion class (passing "our" parameters where
"their" parameters are expected). The risk is real if any legacy call-path client or test
harness builds its connect payload from the `call.transport-created` payload rather than from
its own WebRTC stack. No browser in production would do this, but it is a latent trap that is
invisible in logs.

**Severity:** The WHIP/WHEP paths (the hot production path) parse the client's SDP offer and
extract dtlsParameters from the offer itself, so they are NOT affected. This issue only touches
the WebSocket-signalling `call.*` path, which appears to be a legacy/internal signalling
mechanism. The risk is low for browser clients but higher for any non-browser automation or
wcli-style CLI caller that uses this socket path.

**Fix sketch:** Add a comment explicitly noting that `dtlsParameters` here is the SFU's own
parameters, and document the expected `call.connect-transport` response must carry the browser's
own DTLS parameters (from `RTCPeerConnection.localDescription` after `setLocalDescription`).
Consider renaming the emitted field to `sfuDtlsParameters` to make the directionality
unambiguous.

---

### Finding F10 — `webrtcEvents.js` `create-transport` same class as F1 (POSSIBLY-WRONG, MEDIUM)

**Location:** `src/websocket/events/webrtcEvents.js:54-56` — `create-transport` response carries
`dtlsParameters: transport.dtlsParameters`.

**The issue:** Same concern as F1 but on the older WebRTC socket event path. A client receiving
the SFU's local `dtlsParameters` must NOT use them as-is to call `connect-transport`. The
correct flow is: client uses the returned ICE/DTLS params to finalize its own SDP, calls
`RTCPeerConnection.setRemoteDescription`, and then sends its own
`localDescription.dtlsParameters` back. If a non-browser SDK (wcli, a Python test, etc.) uses
the create-transport response parameters directly in the connect-transport call, the SFU will
call `transport.connect({dtlsParameters: <SFU's own parameters>})`, which passes mediasoup its
own fingerprint as the "remote" fingerprint. Mediasoup's DTLS will then reject the real
browser's ClientHello because the fingerprint won't match.

---

### Finding F7 — `pipeConsumer.id` used as produce `id` in mesh fan-out (POSSIBLY-WRONG, MEDIUM)

**Location:** `src/mesh/MeshPipeManager.js:639-648` — the fan-out RPC payload sends
`id: pipeConsumer.id` (the consumer's id on the source node) and the target node's
`handleRemoteProduce` passes it as `id` to `transport.produce()`.

**The issue:** mediasoup's `PipeTransport.produce({id, kind, rtpParameters})` — the `id` here
is the ID to assign to the NEW producer on the receiving end. The code is using the source
node's consumer id as the receiving node's producer id. This is a named mediasoup pattern (the
"pipe" convention links consumer-on-sender to producer-on-receiver via matching IDs), but it
crosses the "our id" / "their id" semantic boundary. The correctness depends on mediasoup
allowing the caller to prescribe the producer id — which mediasoup v3 does support via
`internal.producerId` if you supply an id. If at some point the ids collide with a locally-
created producer on the target node (because two fan-outs race with the same consumer id), the
`handleRemoteProduce` idempotency guard catches it, but the root cause would be a naming
boundary violation. Current production behavior appears correct because mediasoup namespaces
producers by transport, so cross-transport id collisions can't happen. Confidence is MEDIUM
because the semantic mismatch is latent rather than immediately harmful.

---

## 4. Files Inspected

- `/Users/dev/Projects/live-video-streaming/src/whip/sdpUtils.js` — DTLS role mapping, `parseOffer`, `buildAnswer`, SDP direction
- `/Users/dev/Projects/live-video-streaming/src/whip/simulcastParser.js` — simulcast layer ordering / rid assignments
- `/Users/dev/Projects/live-video-streaming/src/managers/TransportManager.js` — `connectTransport`, `createProducerTransport`, `createConsumerTransport`, `createPipeTransport`, DTLS parameters propagation
- `/Users/dev/Projects/live-video-streaming/src/api/channels/index.js` — WHIP handler (lines 40-660): offer parse → transport connect → buildAnswer sequencing
- `/Users/dev/Projects/live-video-streaming/src/api/channels/whep.js` — WHEP handler: offer parse → transport connect → buildAnswer → direction flip
- `/Users/dev/Projects/live-video-streaming/src/api/channels/transports.js` — REST transport create/connect endpoints
- `/Users/dev/Projects/live-video-streaming/src/websocket/events/webrtcEvents.js` — WS `create-transport`, `connect-transport` events
- `/Users/dev/Projects/live-video-streaming/src/websocket/events/callEvents.js` — WS `call.accept`, `setupCallMedia`, `call.connect-transport`
- `/Users/dev/Projects/live-video-streaming/src/mesh/MeshPipeManager.js` — `ensurePipe`, `handleHandshake`, `fanOutProducer`, `_fanOutToOne`, `handleRemoteProduce`
- `/Users/dev/Projects/live-video-streaming/src/taps/TapManager.js` — `buildSdp` (ffmpeg receive), `buildWhipOfferSdp` (outbound WHIP push)
- `/Users/dev/Projects/live-video-streaming/src/recording/RecordingManager.js` — `buildSdp` (ffmpeg recording), `startRecording`
- `/Users/dev/Projects/live-video-streaming/src/hls/HlsMuxer.js` — `buildSdp` (ffmpeg HLS mux)
- `/Users/dev/Projects/live-video-streaming/src/thumbnails/ThumbnailManager.js` — `buildSdp` (ffmpeg thumbnail extract)
- `/Users/dev/Projects/live-video-streaming/.agent/DTLS-FAILURE-DIAGNOSIS-2026-06-13.md` — pcap analysis + root-cause narrative for `f161753`
