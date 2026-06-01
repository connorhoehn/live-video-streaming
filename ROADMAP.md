# Roadmap: Local IVS-Compatible Streaming Cluster

## Status snapshot — 2026-06-01

The IVS-parity data plane is **complete** (see `.agent/CONSTITUTION.md`
lines 52–89). Phase F (post-parity extensions) and Phase G (drop-in IVS
tools) are shipped. Direction shift on 2026-05-30 (operator handoff
hub#408): stop building deeper into the IVS-emulation shims; ship a
first-class LVS-native client SDK and the comprehensive engineering
surface tracked as Phase H below.

What's actually pending vs the original Phase F/G framing:

- **F4 storage backends** — `src/storage/` provides local + S3; GCS and
  Azure configs are accepted by `PUT /:arn/recording-config` but the
  upload adapters are partial. Streaming-segment uploads land per
  recording-config; long-stream disk pressure path not fully validated.
- **G8 mobile shims** — intentionally unstarted; out-of-scope unless
  mobile re-enters the picture.
- **Phase F mesh-pipe RPC flip** — completed 2026-06-01:
  `USE_DCORE_PEER_MESSAGING` flag deleted, legacy HTTP fan-out path
  (`src/api/mesh/{handshake,produce,reset}.js`) deleted; cross-pod RPC
  always rides distributed-core PeerMessaging (hub#1007).
- **IVS-emulation shims removed (2026-06-01):** `sdk-shim/` (AWS SDK
  shape) and `cli/` (`local-ivs` / `local-ivs-realtime` AWS-CLI shape)
  + `player-shim/` (IVS player wrapper) deleted from tree. Consumers
  migrated to `@connorhoehn/lvs-client` (Phase H1, hub#1179) or direct
  `/api/channels/*` HTTP. `web-broadcast-shim/` retained for one more
  external-consumer migration cycle (gateway + OrgIQ → hub#1190).

Phase H (LVS-native engineering surface) is loaded as hub tasks
#1179–1190 and tracked below in a new section. Active integration-loop
grind with `websocket-gateway` is unchanged — `CLAUDE.md` and
`HANDOFF-FROM-WSG-FOLLOWUPS.md` carry the bug-class queue; the hub is
the source of truth for current task IDs.

---

## Goal

A self-hosted, locally-runnable alternative to AWS IVS — same conceptual surface (channels, stream keys, WHIP/WHEP, RTMP, HLS, recording, webhooks) running on a developer's laptop, an on-prem box, or a small cloud VM, with no AWS dependency.

"Compliant" = feature-parity with the IVS API surface. Not a bit-for-bit AWS SDK clone, but close enough that a client written for IVS Stages or Channels ports with thin adapter code.

---

## Architecture (current)

```
                     ┌──────────────┐
                     │ Coordinator  │      Redis  ◄── shared state
                     │   :4000/api  │      :6377      (channels, mesh,
                     └──────┬───────┘                  active nodes,
                            │                          recordings, webhooks)
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
  ┌──────────┐         ┌──────────┐         ┌──────────┐
  │  sfu-0   │◄───────►│  sfu-1   │◄───────►│  sfu-2   │   ... sfu-N
  │  3001    │  pipe   │  3001    │  pipe   │  3001    │
  │ mediasoup│ trans-  │ mediasoup│ trans-  │ mediasoup│
  │ + RTMP   │ ports   │ + RTMP   │ ports   │ + RTMP   │
  │ + HLS    │         │ + HLS    │         │ + HLS    │
  │ + REC    │         │ + REC    │         │ + REC    │
  └──────────┘         └──────────┘         └──────────┘
        │                   │                   │
        └─────────────┬─────┴───────────────────┘
                      ▼
            ┌────────────────┐  ┌──────────────┐  ┌─────────────┐
            │ coturn (TURN)  │  │  Prometheus  │  │   Grafana   │
            └────────────────┘  └──────────────┘  └─────────────┘
```

Per-pod HTTP API surface (mediasoup-client + IVS-shaped):

```
/api/channels                           CRUD + recording config
/api/channels/:arn/whip                 WHIP ingest
/api/channels/:arn/whep                 WHEP playback (POST = subscribe)
/api/channels/:arn/whep/:transportId    PATCH = trickle ICE / ICE restart (draft-ietf-wish-whep-03 §4.4); DELETE = teardown (§4.2)
/api/channels/:arn/transports/*         mediasoup-client transports
/api/channels/:arn/hls/playlist.m3u8    HLS playback (LL + ABR variants)
/api/channels/:arn/hls/:segment         segments / partials / init
/api/channels/:arn/participant-tokens   short-lived JWT minting
/api/channels/:arn/recordings           past recording list
/api/channels/:arn/recording-config     PUT recording config
/api/channels/:arn/webhook              PUT webhook URL
/api/mesh/pipe/*                        internal mesh coordination
/api/metrics                            Prometheus exposition
/api/qoe/streams                        JSON QoE snapshot
/api/health                             pod health
```

Plus RTMP server on `1935` (NodePort `30478` for external OBS).

Cluster behavior:
- StatefulSet of N SFU pods, headless service for stable DNS, lower-id-initiates handshake forms a full mesh of pipe transports.
- Each pod has all APIs — no central server-of-truth besides Redis.
- Coordinator is a separate pod for cluster-wide visibility but is **not** in the data path.
- Auto-discovery via Redis active-nodes list (3s scan); self-healing on pod restart via reset-broadcast pattern.
- HPA on CPU 60% min 3 max 8.
- Graceful shutdown: SIGTERM → broadcast reset to peers → drain pipes → exit (10s grace).

---

## Completed Work

| Phase | Feature | Status |
|---|---|---|
| 0 | Mesh refactor (in-process MeshPipeManager) | ✅ validated end-to-end |
| A1 | Pipe lifecycle cleanup on close | ✅ |
| A2 | Dead-peer eviction (N-failure threshold) | ✅ |
| A3 | Stale-pipe sweep against Redis | ✅ |
| A4 | Chaos test (kill sfu-1 mid-stream) | ✅ passes |
| B1 | Channels resource (CRUD + ARN + streamKey + Redis) | ✅ |
| B2a | Channel-aware mediasoup-client API | ✅ |
| B2b | WHIP ingest (real SDP, sdp-transform) | ✅ |
| B2c | WHEP playback (POST subscribe + PATCH trickle/ICE-restart + DELETE teardown) | ✅ |
| C1 | Pion WHIP/WHEP test client pod | ✅ 80 video packets cross-pod |
| C2 | JWT participant tokens (HS256, role-scoped) | ✅ code; smoke pending |
| C3 | Webhooks (stream.started/ended, retry queue) | ✅ code; not exercised |
| C4 | Per-stream QoE metrics + /metrics Prom endpoint | ✅ code; not scraped yet |
| D1 | RTMP ingest (node-media-server + ffmpeg bridge) | ✅ code; validate script ready |
| D2 | HLS playback (per-channel ffmpeg pipeline) | ✅ code; validate script ready |
| D3 | LL-HLS (partial fmp4 + blocking msn/part queries) | ✅ code; validate script ready |
| D4 | Recording (fragmented MP4, S3 optional) | ✅ code; validate script ready |
| D5 | ABR ladder (1080p/720p/480p + audio) | ✅ code; validate script ready |
| E1 | Graceful pod scale-down (broadcast shutdown) | ✅ |
| E2 | coturn TURN/STUN | ✅ pod up |
| E3 | TLS at ingress (cert-manager + traefik) | ✅ manifests; manual one-off install |
| E4 | Prometheus + Grafana with sfu-overview dashboard | ✅ pods up |

**Outstanding from above**: run `scripts/validate-all.sh` to confirm everything still works in the integrated cluster after the multi-agent merge.

---

## IVS Feature Parity Matrix

All IVS-parity features are always active — `USE_DISTRIBUTED_CORE` has
been removed; distributed-core is the only coordination mode.

| IVS feature | Status | Notes |
|---|---|---|
| Multi-node SFU + mesh fan-out | ✅ | self-healing, validated 3–5 SFUs |
| Channel resource | ✅ | ARN/streamKey shape matches IVS |
| WHIP ingest (Stages) | ✅ | validated with Pion |
| WHEP playback (Stages) | ✅ | validated with Pion |
| RTMP ingest (Channels) | ✅ | code; validation pending |
| HLS playback (Channels) | ✅ | code; validation pending |
| LL-HLS | ✅ | env-toggled (`HLS_LOW_LATENCY=true`) |
| ABR transcoding | ✅ | env-toggled (`HLS_ABR_ENABLED=true`) |
| Recording to disk / S3 | ✅ | optional S3 via @aws-sdk/client-s3 |
| Recording TTL GC (hub#144) | ✅ | leader-elected `RecordingGc` via `SingletonManager`; on by default |
| Ghost-channel reaper | ✅ | leader-elected in-process `ChannelReaper` singleton |
| Cross-pod stream-events fan-out | ✅ | `clusterAdapter.pubsub` always wired |
| Webhooks (stream.started/ended/recording.completed) | ✅ | retry queue in Redis |
| JWT participant tokens | ✅ | RS256 (preferred) or HS256 fallback, role-scoped |
| RS256 + JWKS (hub#145) | ✅ | `/.well-known/jwks.json` always mounted |
| Stream-key Bearer auth | ✅ | accepted alongside JWT |
| Horizontal scaling (manual + HPA) | ✅ | HPA wired |
| Pod chaos recovery | ✅ | Raft reclaim via ChannelOwnershipRouter |
| Per-stream QoE metrics | ✅ | Prometheus /api/metrics |
| TURN/STUN | ✅ | coturn |
| TLS termination | ✅ | cert-manager + traefik (manual one-off) |
| Prometheus + Grafana | ✅ | pre-built sfu-overview dashboard |
| Multi-region / failover | ❌ | Out of scope (local) |
| Bit-for-bit AWS SDK wire compat | ❌ | Out of scope |
| DRM | ❌ | Out of scope |

---

## Phase F status — Extensions beyond IVS parity

| Item | Status | Notes |
|---|---|---|
| F1 Auto-generated thumbnails | ✅ shipped | `src/thumbnails/ThumbnailManager.js`; `GET /api/channels/:arn/thumbnail.jpg`; per-recording thumbnail at stop time (5b9f587) |
| F2 Real ops dashboard | ✅ shipped | `ui/src/` — React SPA w/ routes for channels, cluster, dashboard, metrics, nodes, recordings, studio, watch; Tailwind v4 conversion shipped (66d28db onwards) |
| F3 Tap API | ✅ shipped | `src/taps/TapManager.js` + POST/GET/DELETE `/api/channels/:arn/taps`; WHIP outbound negotiation (87dcbaf); Redis-backed `loadAllTapConfigs` boot-restore + churn poller (ce85105, hub#995). Production Whisper + Deepgram sinks tracked as Phase H6 (hub#1184). |
| F4 Storage backends | 🟡 partial | `src/storage/`; local + S3 work; GCS/Azure configs accepted but adapter coverage incomplete; streaming-segment uploads on the per-recording-config path |
| F5 WebSocket push for stream state | ✅ shipped | `src/ws/stageWsServer.js`, `streamEvents.js`; cross-pod fan-out via `clusterAdapter.pubsub`; recording.state.changed on the bus (1ce8b9d, hub#991) |
| F6 DVR / time-shifted playback | ✅ shipped | `src/dvr/DvrPlaylist.js`; `GET /api/channels/:arn/dvr/playlist.m3u8` + segments by index; directory-shape recordings + segment-streaming hardening (1938b8d) |
| F7 Production JWT (RS256 + JWKS) | ✅ shipped | `src/auth/keys.js`, JWKS endpoint always mounted; runtime rotation via `POST /api/admin/keys/rotate` (f4fd85f, hub#996). Tenant claims + per-channel scopes tracked as Phase H8 (hub#1186). |
| F8 AWS SDK shim packages | ❌ removed (2026-06-01) | `sdk-shim/`, `cli/`, `player-shim/` deleted from tree. `web-broadcast-shim/` retained pending external migration (gateway + OrgIQ → `@connorhoehn/lvs-client`, hub#1190). |

## Phase G status — IVS tools compatibility

| Item | Status | Notes |
|---|---|---|
| G1 Web Broadcast SDK shim | 🟡 deprecated | `web-broadcast-shim/` retained pending external-consumer migration (gateway + OrgIQ → `@connorhoehn/lvs-client`, hub#1190). Has DEPRECATED runtime banner. |
| G2 Player SDK shim | ❌ removed (2026-06-01) | `player-shim/` deleted. Consumer migration path: hls.js + DATERANGE via `frag-changed` events. |
| G3 AWS CLI shim (`local-ivs`) | ❌ removed (2026-06-01) | `cli/` deleted. Use `/api/channels/*` HTTP directly or LVS admin UI (`ui/src/`). |
| G4 CloudWatch exporter | ✅ shipped | `src/exporters/CloudWatchExporter.js`; lazy-requires `@aws-sdk/client-cloudwatch`, opt-in via `CLOUDWATCH_NAMESPACE` |
| G5 EventBridge envelope for webhooks | ✅ shipped | `src/services/webhookDispatcher.js` `buildEventBridgePayload`; opt-in via `WEBHOOK_FORMAT=eventbridge` |
| G6 IVS Chat compatibility | ✅ shipped | `src/ws/ChatHub.js`, `chatWsServer.js`; ban/unban + chat-token mint via `/api/channels/:arn/chat/*` and `/chat-tokens` |
| G7 Browser broadcast studio | ✅ shipped | `ui/src/Studio.tsx` + `ui/src/routes/studio/` (ChannelCombobox, PreviewOverlays, StatusStrip); multi-tile HangoutLayout (2fd7a71) |
| G8 iOS / Android Broadcast SDK shims | ❌ unstarted | Intentionally out-of-scope; revisit only if mobile re-enters scope |

---

## Phase F — Extensions beyond IVS parity

These are user-driven additions that go beyond IVS feature parity and make the cluster useful for richer use cases.

### F1. Auto-generated thumbnails (~1 hr) — ✅ shipped
FFmpeg already runs per channel for HLS. Add a second output path:
```
-vf fps=1/10 -update 1 -y /thumbnails/<arn>.jpg
```
- New endpoint `GET /api/channels/:arn/thumbnail.jpg`.
- Webhook `stream.thumbnail.updated` fires every N seconds for downstream pipelines (cards, previews, OG images).
- Configurable interval per channel (`thumbnailIntervalSeconds`, default 10).

### F2. Real ops dashboard (~half-day) — ✅ shipped
Replace `public/index.html` (producer test) with a proper React/Svelte SPA at `/admin`:
- Channels table — name, ARN, streamKey (rotate inline), live status, current viewers, ingest URL, playback URL, thumbnail preview.
- Per-channel detail — live producer list with codecs/bitrate, recording state, webhook config, rotate key, delete.
- Mesh visualization — node graph showing pipes + producers, polled from `/api/mesh/pipe/producers` and `/api/qoe/streams` per pod.
- Recordings — list with play (HLS), download, delete.
- Live metrics charts pulled from Grafana (iframed) or Prometheus directly.
- Auth: shared admin password from env, OR JWT.

Stack tradeoff: Svelte/Vite is fastest to scaffold, React if your other apps use it. State management trivially small (just polling + HTMX-style updates would suffice).

### F3. Tap API for transcription / agentic consumers (~half-day) — ✅ shipped (hub#995); production sinks Phase H6 (hub#1184)
Today's egress paths are WHEP (browser) and HLS (player). Downstream services (transcription, moderation, agent reactions) need a simpler interface. Add:

```
POST /api/channels/:arn/taps
  { destination: { type: 'rtp' | 'webhook-pcm' | 'whip', target: '...' },
    kinds: ['audio'] | ['audio','video'],
    transcode?: { codec: 'opus' | 'pcm_s16le', sampleRate: 16000 } }
→ { tapId, ... }
```

Each tap creates a Consumer + PlainTransport (or WHIP forwarder), optionally re-encodes audio to PCM 16k mono via FFmpeg (canonical input for Whisper/Deepgram/etc), and pushes to the destination.

- `DELETE /api/channels/:arn/taps/:id` to stop.
- `GET /api/channels/:arn/taps` to list.
- Persist tap configs in Redis so they survive pod restarts (re-establish on new producer).

This unlocks: Whisper transcription, Anthropic API for moderation/captions, real-time agent reactions on stream events, archival, content scanning.

### F4. Per-channel storage backend abstraction (~2 hr) — 🟡 partial
- Already have local + S3 for recording. Add: minio-compatible (auto-detected via `S3_ENDPOINT` env), GCS, Azure Blob.
- Make recording uploads streaming (not "wait until ffmpeg exits then upload entire MP4") so long streams don't blow disk. FFmpeg `-f segment` + per-segment upload.

### F5. WebSocket push for stream state (~1 hr) — ✅ shipped
Today clients poll `/api/channels/:arn/producers` to discover new participants. Add a WebSocket per channel that pushes `participant.joined / left / producer.added / removed` events as they happen. Wire into MeshPipeManager hooks.

### F6. DVR / time-shifted playback (~half-day) — ✅ shipped
Recording already exists. Add:
- `GET /api/channels/:arn/dvr/playlist.m3u8?from=ISO&to=ISO` — synthesize HLS playlist from recorded segments within the time window.
- "Pause and resume" UX: client adds `?from=NOW-30s` to start watching from 30s ago.

### F7. Production JWT (~2 hr) — ✅ shipped (rotation API hub#996, tenant scopes Phase H8 hub#1186)
Move from HS256 with shared secret to RS256 with rotating key pairs. JWKS endpoint `/.well-known/jwks.json`.

### F8. AWS SDK shim package (~1 day) — ✅ shipped
Optional npm package `@local-ivs/sdk-shim` exposing the AWS SDK shape (CreateChannel, CreateStage, CreateParticipantToken, etc.) but pointing at our cluster. Lets your existing IVS-using apps drop in without code changes.

---

## Phase G — IVS tools compatibility (drop-in replacement)

These make the cluster usable from IVS's standard developer surface so existing apps, scripts, and infra-as-code don't need to be rewritten.

### G1. Web Broadcast SDK shim (~half-day) — ✅ shipped
Browser-side npm package `@local-ivs/web-broadcast` mimicking [`@amazon-ivs/web-broadcast`](https://docs.aws.amazon.com/ivs/latest/RealTimeUserGuide/broadcast-web.html). API surface:
- `Stage` class — `new Stage(token, strategy)`, `.join()`, `.leave()`, `.publish(stream)`, `.unpublish()`.
- `LocalStageStream` wraps a `MediaStreamTrack`.
- `StageEvents.STAGE_PARTICIPANT_PUBLISHED / UNPUBLISHED / LEFT`.

Under the hood: WHIP for publish, WHEP for subscribe (one per remote participant, discovered via WebSocket push from F5). Drop-in for IVS hangout apps without changing client code.

**Discovery channel:** `/api/channels/:arn/ws` (raw WebSocket, JWT in `subscribe-channel` body) IS mounted and verified end-to-end (5/5 cross-pod test green per commit b3d5db3). Server-side adapter in `src/ws/stageWsServer.js` bridges `StreamEventsHub` fan-out (`producer.added` / `producer.removed` / `participant.left`) into flat JSON frames the shim's `_handleWsMessage()` consumes. Integration test: `test/stage-ws-server.test.js`. Cross-pod propagation (a viewer on sfu-1 seeing `producer.added` from a WHIP publisher on sfu-2) is always active via `clusterAdapter.pubsub`.

### G2. Player SDK shim (~2 hr) — ✅ shipped
Browser-side `@local-ivs/player` mimicking [`@amazon-ivs/player`](https://docs.aws.amazon.com/ivs/latest/LowLatencyUserGuide/player-web.html). Internally wraps `hls.js` pointed at our `/api/channels/:arn/hls/playlist.m3u8`. Methods: `attachHTMLVideoElement`, `load(url)`, `play`, `pause`, `setVolume`, `addEventListener('Player.PLAYING' | 'Error' | 'StateChange')`.

### G3. AWS CLI shim (`local-ivs` command) (~2 hr) — ✅ shipped
Bash/Node script installable as `local-ivs` that mimics `aws ivs` and `aws ivs-realtime` commands:
```bash
local-ivs create-channel --name foo
local-ivs list-channels
local-ivs delete-channel --arn arn:local:ivs:channel/...
local-ivs-realtime create-stage --name foo
local-ivs-realtime create-participant-token --stage-arn ... --capabilities PUBLISH SUBSCRIBE
```
All POSTs to local cluster; outputs AWS-CLI-compatible JSON. Reads endpoint from `~/.local-ivs/config` or env.

### G4. CloudWatch metrics exporter (~3 hr) — ✅ shipped
Sidecar (or in-process) that pulls our `/api/metrics` Prometheus output and pushes to a configurable CloudWatch endpoint. Metric names mapped to AWS IVS metric shapes (`IngestVideoBitrate`, `IngestAudioBitrate`, `ConcurrentViews`, `WatchTime`, etc.). Optional — only enabled if `CLOUDWATCH_NAMESPACE` env is set.

### G5. EventBridge envelope for webhooks (~1 hr) — ✅ shipped
Webhook payloads currently use our own `{type, channelArn, occurredAt, data}`. Add an env-toggle `WEBHOOK_FORMAT=eventbridge` that wraps in EventBridge's standard envelope (`source: 'aws.ivs', detail-type: 'IVS Stream State Change', detail: {...}`). Lets EventBridge-aware consumers receive events as-is.

### G6. IVS Chat compatibility (~half-day) — ✅ shipped
Add `/api/channels/:arn/chat` WebSocket endpoint mimicking the [Amazon IVS Chat](https://docs.aws.amazon.com/ivs/latest/ChatUserGuide/) wire protocol — `SendMessage`, `DeleteMessage`, `DisconnectUser`, message types. Backed by Redis pub/sub. Token: same JWT (additional scope in JWT claim).

### G7. Browser-based broadcast studio (~1 day) — ✅ shipped
Replace the need for OBS for casual users — a `/admin/studio` page in the existing dashboard that:
- Captures local camera/screen via `getUserMedia`/`getDisplayMedia`.
- Picks a channel to publish to.
- Sends via WHIP using the shim from G1.
- Shows preview, live indicator, basic controls.

Mirrors what AWS provides in the IVS Console.

### G8. iOS/Android Broadcast SDK shims (~1 week each, optional, big lift) — ❌ unstarted (out of scope unless mobile re-enters)
Wrap WHIP + standard mobile WebRTC into Swift Package / Android library mimicking IVS Broadcast SDK API. Ship only if mobile is in scope.

---

## Cost Analysis vs AWS IVS

Rough numbers, assumes us-east-1 prices, public internet egress. **Self-hosted (cloud)** assumes one `t3.large` (~$60/mo on-demand) or equivalent on Hetzner/DO/etc. for ~$20/mo.

| Scenario | AWS IVS | Self-hosted (cloud, AWS-egress prices) | Self-hosted (on-prem / Hetzner) |
|---|---|---|---|
| 1 broadcaster, 100 viewers, 1 Mbps, 1 hr (HLS) | ~$2.75 | ~$0.08 + amortized server | ~$0 |
| 10 broadcasters, 50 viewers each, 1 hr (Stages real-time) | ~$70 | ~$1 server + ~$2 egress | ~$0 |
| 24×7 always-on stream, 10 viewers | ~$15/day (channel) | ~$2/day server + tiny egress | ~$0 |
| 1000 broadcasters, 10K viewers each (large event, 2 hr) | ~$11,000 | needs ~5 t3.large + ~$900 egress = ~$905 | not realistic at this scale on-prem |

**Rule of thumb**: IVS gets expensive fast at high broadcaster count, 24×7 ops, or many concurrent recordings. Self-hosted on a t3.large can comfortably handle ~50 concurrent 720p streams with mesh fan-out. Egress dominates self-hosted cost beyond ~10K viewer-hours/day; on-prem (residential business connection or colo) eliminates that.

The crossover where IVS becomes worth it: **low concurrent broadcaster count (< 5) + bursty viewer counts where you don't want to pay for idle servers**. For everything else, this cluster wins on cost.

---

## Out-of-scope (intentional)

- Multi-region failover, geo-routing.
- Bit-for-bit AWS SDK wire compatibility (use F8 shim if you need source compat).
- DRM / token-protected playback beyond signed URLs.
- Server-side composition / mixing (use a client-side compositor or per-participant rendering).

---

## Phase H — LVS-native engineering surface (post-shim direction)

Direction shift 2026-05-30 (operator handoff hub#408): IVS-emulation
shim packages (F8, G1) are deprecated; the next chunk of work is
first-class LVS-native infrastructure. The comprehensive scope is
loaded into the hub as tasks #1179–1190; one-line summary below.

| Item | Hub | Priority | Status |
|---|---|---|---|
| H1. `@connorhoehn/lvs-client` SDK — typed, ESM+CJS, native WHIP/WHEP, mediasoup-rtc bridge, direct `getStats()` | hub#1179 | P1 | 🟡 in flight |
| H2. Multi-SFU mesh — cascading participants beyond single-pod capacity (pipe-transports + SFUMesh coordinator) | hub#1180 | P1 | open |
| H3. Server-side TranscoderService — mixed-output recording + simulcast preview (grid / spotlight / screen-primary layouts) | hub#1181 | P1 | open |
| H4. Adaptive bitrate + simulcast — per-consumer BWE + LayerSelector | hub#1182 | P2 | open |
| H5. DVR seekable playback — key-frame index + thumbnail strip + dvr.m3u8 | hub#1183 | P2 | open |
| H6. Tap framework production sinks — Whisper (HTTP batch) + Deepgram (live WS) | hub#1184 | P2 | open |
| H7. WHIP/WHEP hardening — ICE restart + network-quality survey + TURN relay fallback | hub#1185 | P2 | open |
| H8. Tenant isolation + per-channel permission scopes (production auth) | hub#1186 | P2 | open |
| H9. RTP-level Prometheus metrics — per-track jitter / loss / NACK / PLI / FIR | hub#1187 | P3 | open |
| H10. 1000-participant load baseline + chaos coverage | hub#1188 | P3 | open |
| H11. Recording lifecycle — S3 multi-part upload + retention policies + lifecycle hooks | hub#1189 | P3 | open |
| H12. Web-broadcast-shim deprecation + delete | hub#1190 | P3 | open |

---

## Immediate next step

Phase F + Phase G are essentially shipped — see the status tables above.
Remaining Phase F roadmap work is narrow:

- **F4 storage** — round out GCS/Azure upload adapters and validate
  long-stream streaming-upload pressure.

The active engineering surface is **Phase H** (hub#1179–1190 above);
priority order is H1 (SDK, unblocks shim deprecation) → H2 (mesh) → H3
(transcoder) → P2 tier in any order.

In parallel, the **integration loop** with `websocket-gateway`'s
hangout / call / recording widgets continues — bug-class queue
(remote-peer black-screen, screen-share fan-out across tabs,
intermittent recording playback) lives in the hub. The validation
surface is `../websocket-gateway/e2e/{calls,hangout,recordings}/`
under Playwright. The integration-loop runner (`scripts/run-integration-loop.sh`,
shipped hub#1143/1144/1145) auto-files comments-or-tasks per failure class
and raises a blocker after three consecutive strikes.

For end-to-end verification of an integrated cluster, run
`scripts/validate-all.sh`.
