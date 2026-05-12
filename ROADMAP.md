# Roadmap: Local IVS-Compatible Streaming Cluster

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
/api/channels/:arn/whep                 WHEP playback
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
| B2c | WHEP playback | ✅ |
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

Activation footnotes:
- **[L+D]** active in both legacy coordinator mode and distributed-core mode
- **[D]** active only when `USE_DISTRIBUTED_CORE=true` (see `hack/RUNBOOK-DCORE-FLIP.md`); dormant in default legacy mode
- **[L+CronJob]** legacy mode relies on the `channel-reaper` k8s CronJob; dcore mode uses the in-process leader-elected singleton

| IVS feature | Status | Notes |
|---|---|---|
| Multi-node SFU + mesh fan-out | ✅ [L+D] | self-healing, validated 3–5 SFUs |
| Channel resource | ✅ [L+D] | ARN/streamKey shape matches IVS |
| WHIP ingest (Stages) | ✅ [L+D] | validated with Pion |
| WHEP playback (Stages) | ✅ [L+D] | validated with Pion |
| RTMP ingest (Channels) | ✅ [L+D] | code; validation pending |
| HLS playback (Channels) | ✅ [L+D] | code; validation pending |
| LL-HLS | ✅ [L+D] | env-toggled |
| ABR transcoding | ✅ [L+D] | env-toggled (CPU heavy) |
| Recording to disk / S3 | ✅ [L+D] | optional S3 via @aws-sdk/client-s3 |
| Recording TTL GC (hub#144) | ✅ [D] | `RecordingGc` worker; activates via `SingletonManager` only in dcore mode |
| Ghost-channel reaper | ✅ [L+CronJob, D] | dcore: in-process leader-elected; legacy: external CronJob (`k8s/channel-reaper-cron.yaml`) |
| Cross-pod stream-events fan-out | ✅ [D] | dcore: `clusterAdapter.pubsub`; legacy: per-pod only |
| Webhooks (stream.started/ended/recording.completed) | ✅ [L+D] | retry queue in Redis |
| JWT participant tokens | ✅ [L+D] | HS256, role-scoped |
| RS256 + JWKS (hub#145) | ✅ [L+D] | `/.well-known/jwks.json` mounted in both modes |
| Stream-key Bearer auth | ✅ [L+D] | accepted alongside JWT |
| Horizontal scaling (manual + HPA) | ✅ [L+D] | HPA wired |
| Pod chaos recovery | ✅ [L+D] | reset broadcast + eviction (legacy); Raft reclaim (dcore) |
| Per-stream QoE metrics | ✅ [L+D] | Prometheus /api/metrics |
| TURN/STUN | ✅ [L+D] | coturn |
| TLS termination | ✅ [L+D] | cert-manager + traefik (manual one-off) |
| Prometheus + Grafana | ✅ [L+D] | pre-built sfu-overview dashboard |
| Multi-region / failover | ❌ | Out of scope (local) |
| Bit-for-bit AWS SDK wire compat | ❌ | Out of scope |
| DRM | ❌ | Out of scope |

---

## Phase F — Extensions beyond IVS parity

These are user-driven additions that go beyond IVS feature parity and make the cluster useful for richer use cases.

### F1. Auto-generated thumbnails (~1 hr)
FFmpeg already runs per channel for HLS. Add a second output path:
```
-vf fps=1/10 -update 1 -y /thumbnails/<arn>.jpg
```
- New endpoint `GET /api/channels/:arn/thumbnail.jpg`.
- Webhook `stream.thumbnail.updated` fires every N seconds for downstream pipelines (cards, previews, OG images).
- Configurable interval per channel (`thumbnailIntervalSeconds`, default 10).

### F2. Real ops dashboard (~half-day)
Replace `public/index.html` (producer test) with a proper React/Svelte SPA at `/admin`:
- Channels table — name, ARN, streamKey (rotate inline), live status, current viewers, ingest URL, playback URL, thumbnail preview.
- Per-channel detail — live producer list with codecs/bitrate, recording state, webhook config, rotate key, delete.
- Mesh visualization — node graph showing pipes + producers, polled from `/api/mesh/pipe/producers` and `/api/qoe/streams` per pod.
- Recordings — list with play (HLS), download, delete.
- Live metrics charts pulled from Grafana (iframed) or Prometheus directly.
- Auth: shared admin password from env, OR JWT.

Stack tradeoff: Svelte/Vite is fastest to scaffold, React if your other apps use it. State management trivially small (just polling + HTMX-style updates would suffice).

### F3. Tap API for transcription / agentic consumers (~half-day)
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

### F4. Per-channel storage backend abstraction (~2 hr)
- Already have local + S3 for recording. Add: minio-compatible (auto-detected via `S3_ENDPOINT` env), GCS, Azure Blob.
- Make recording uploads streaming (not "wait until ffmpeg exits then upload entire MP4") so long streams don't blow disk. FFmpeg `-f segment` + per-segment upload.

### F5. WebSocket push for stream state (~1 hr)
Today clients poll `/api/channels/:arn/producers` to discover new participants. Add a WebSocket per channel that pushes `participant.joined / left / producer.added / removed` events as they happen. Wire into MeshPipeManager hooks.

### F6. DVR / time-shifted playback (~half-day)
Recording already exists. Add:
- `GET /api/channels/:arn/dvr/playlist.m3u8?from=ISO&to=ISO` — synthesize HLS playlist from recorded segments within the time window.
- "Pause and resume" UX: client adds `?from=NOW-30s` to start watching from 30s ago.

### F7. Production JWT (~2 hr)
Move from HS256 with shared secret to RS256 with rotating key pairs. JWKS endpoint `/.well-known/jwks.json`.

### F8. AWS SDK shim package (~1 day)
Optional npm package `@local-ivs/sdk-shim` exposing the AWS SDK shape (CreateChannel, CreateStage, CreateParticipantToken, etc.) but pointing at our cluster. Lets your existing IVS-using apps drop in without code changes.

---

## Phase G — IVS tools compatibility (drop-in replacement)

These make the cluster usable from IVS's standard developer surface so existing apps, scripts, and infra-as-code don't need to be rewritten.

### G1. Web Broadcast SDK shim (~half-day)
Browser-side npm package `@local-ivs/web-broadcast` mimicking [`@amazon-ivs/web-broadcast`](https://docs.aws.amazon.com/ivs/latest/RealTimeUserGuide/broadcast-web.html). API surface:
- `Stage` class — `new Stage(token, strategy)`, `.join()`, `.leave()`, `.publish(stream)`, `.unpublish()`.
- `LocalStageStream` wraps a `MediaStreamTrack`.
- `StageEvents.STAGE_PARTICIPANT_PUBLISHED / UNPUBLISHED / LEFT`.

Under the hood: WHIP for publish, WHEP for subscribe (one per remote participant, discovered via WebSocket push from F5). Drop-in for IVS hangout apps without changing client code.

**Discovery channel:** `/api/channels/:arn/ws` (raw WebSocket, JWT in `subscribe-channel` body) IS mounted and verified end-to-end (5/5 cross-pod test green per commit b3d5db3). Server-side adapter in `src/ws/stageWsServer.js` bridges `StreamEventsHub` fan-out (`producer.added` / `producer.removed` / `participant.left`) into flat JSON frames the shim's `_handleWsMessage()` consumes. Integration test: `test/stage-ws-server.test.js`. Note: in legacy coordinator mode, fan-out is per-pod only; cross-pod propagation (a viewer on sfu-1 seeing `producer.added` from a WHIP publisher on sfu-2) activates with `USE_DISTRIBUTED_CORE=true`.

### G2. Player SDK shim (~2 hr)
Browser-side `@local-ivs/player` mimicking [`@amazon-ivs/player`](https://docs.aws.amazon.com/ivs/latest/LowLatencyUserGuide/player-web.html). Internally wraps `hls.js` pointed at our `/api/channels/:arn/hls/playlist.m3u8`. Methods: `attachHTMLVideoElement`, `load(url)`, `play`, `pause`, `setVolume`, `addEventListener('Player.PLAYING' | 'Error' | 'StateChange')`.

### G3. AWS CLI shim (`local-ivs` command) (~2 hr)
Bash/Node script installable as `local-ivs` that mimics `aws ivs` and `aws ivs-realtime` commands:
```bash
local-ivs create-channel --name foo
local-ivs list-channels
local-ivs delete-channel --arn arn:local:ivs:channel/...
local-ivs-realtime create-stage --name foo
local-ivs-realtime create-participant-token --stage-arn ... --capabilities PUBLISH SUBSCRIBE
```
All POSTs to local cluster; outputs AWS-CLI-compatible JSON. Reads endpoint from `~/.local-ivs/config` or env.

### G4. CloudWatch metrics exporter (~3 hr)
Sidecar (or in-process) that pulls our `/api/metrics` Prometheus output and pushes to a configurable CloudWatch endpoint. Metric names mapped to AWS IVS metric shapes (`IngestVideoBitrate`, `IngestAudioBitrate`, `ConcurrentViews`, `WatchTime`, etc.). Optional — only enabled if `CLOUDWATCH_NAMESPACE` env is set.

### G5. EventBridge envelope for webhooks (~1 hr)
Webhook payloads currently use our own `{type, channelArn, occurredAt, data}`. Add an env-toggle `WEBHOOK_FORMAT=eventbridge` that wraps in EventBridge's standard envelope (`source: 'aws.ivs', detail-type: 'IVS Stream State Change', detail: {...}`). Lets EventBridge-aware consumers receive events as-is.

### G6. IVS Chat compatibility (~half-day)
Add `/api/channels/:arn/chat` WebSocket endpoint mimicking the [Amazon IVS Chat](https://docs.aws.amazon.com/ivs/latest/ChatUserGuide/) wire protocol — `SendMessage`, `DeleteMessage`, `DisconnectUser`, message types. Backed by Redis pub/sub. Token: same JWT (additional scope in JWT claim).

### G7. Browser-based broadcast studio (~1 day)
Replace the need for OBS for casual users — a `/admin/studio` page in the existing dashboard that:
- Captures local camera/screen via `getUserMedia`/`getDisplayMedia`.
- Picks a channel to publish to.
- Sends via WHIP using the shim from G1.
- Shows preview, live indicator, basic controls.

Mirrors what AWS provides in the IVS Console.

### G8. iOS/Android Broadcast SDK shims (~1 week each, optional, big lift)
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

## Immediate next step

Run `scripts/validate-all.sh` to verify the integrated state after the multi-agent merge. Then pick from Phase F based on what unblocks your downstream apps fastest:
- **For agents/transcription** → F3 (tap API).
- **For UX/ops** → F1 (thumbnails) then F2 (dashboard).
- **For drop-in IVS replacement** → F8 (SDK shim).
