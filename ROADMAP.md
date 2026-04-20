# Roadmap: Local IVS-Compatible Streaming Cluster

## Goal

A self-hosted, locally-runnable alternative to AWS IVS — same conceptual surface (channels, stream keys, WHIP/WHEP, RTMP, HLS, recording, webhooks) running on a developer's laptop or small on-prem deployment, with no AWS dependency.

"Compliant" = feature-parity with the IVS API surface. Not a bit-for-bit AWS SDK clone, but close enough that a client written for IVS Stages or Channels can be ported with thin adapter code.

---

## Architecture (current)

```
                     ┌──────────────┐
                     │ Coordinator  │      Redis  ◄── shared state
                     │   :4000/api  │      :6377      (channels, mesh,
                     └──────┬───────┘                  active nodes)
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
  ┌──────────┐         ┌──────────┐         ┌──────────┐
  │  sfu-0   │◄───────►│  sfu-1   │◄───────►│  sfu-2   │   ... sfu-N
  │ :3001    │  pipe   │ :3001    │  pipe   │ :3001    │
  │ mediasoup│ trans-  │ mediasoup│ trans-  │ mediasoup│
  └──────────┘  ports  └──────────┘  ports  └──────────┘
        ▲                   ▲                   ▲
        │ ┌─────────────────┴─────────────────┐ │
        │ │  HTTP API (per pod):              │ │
        │ │   /api/channels/*    (CRUD)       │ │
        │ │   /api/channels/:arn/whip   (WHIP)│ │
        │ │   /api/channels/:arn/whep   (WHEP)│ │
        │ │   /api/channels/:arn/transports/* │ │
        │ │     (mediasoup-client API)        │ │
        │ │   /api/mesh/pipe/*   (internal)   │ │
        │ │   /api/health, /api/metrics       │ │
        │ └───────────────────────────────────┘ │
```

- StatefulSet of N SFU pods, headless service for stable DNS, lower-id-initiates handshake to form a full mesh of pipe transports.
- Each pod has all APIs — no central server-of-truth besides Redis.
- Coordinator is a separate pod for cluster-wide visibility but is **not** in the data path.
- Auto-discovery via Redis active-nodes list (3s scan); self-healing on pod restart via reset-broadcast pattern.

---

## Completed Work (this session)

### Phase 0 — Mesh refactor ✅
- Replaced broken `init-pipe-links.js` orchestration with in-process `MeshPipeManager`.
- Pipe transports keyed by remote node id, lower-id-initiates handshake, idempotent accept.
- Background scan loop (3s) for new peers; reset-broadcast for self-healing on restart.
- HTTP timeouts on handshake (4s) so dead peers fail fast.
- Lifecycle cleanup on transport close, dead-peer eviction after N consecutive failures.
- **Validated**: cross-node fan-out, scale-up 3→5 SFUs, kill-pod chaos recovery.

### Phase 1 — Channels resource ✅
- `ChannelStore` (Redis-backed): create / get / list / delete / rotate stream key.
- `arn:local:ivs:channel/<uuid>` IDs, `sk_<random>` stream keys.
- `/api/channels` CRUD endpoints.

### Phase 2 — Ingest/playback (partial) ⚠️
- ✅ Channel-aware **mediasoup-client API** (`/api/channels/:arn/transports/*`) with Bearer streamKey auth on producer paths.
- ✅ **WHIP** ingest (`POST /api/channels/:arn/whip`) — code complete, real SDP exchange via `sdp-transform`.
- ✅ **WHEP** playback (`POST /api/channels/:arn/whep`) — code complete.
- ⚠️ **Not yet validated** with a real WHIP/WHEP client (FFmpeg 7.1 from common static builds doesn't include WHIP muxer; need Pion or Gst).

### Infrastructure ✅
- Dockerfile + Tilt + k3s (colima) workflow.
- StatefulSet (3 replicas, scalable), headless service, downward API for podIP-based mesh announce.
- HPA (CPU 60%, min 3 max 8, metrics-server validated).
- Tester pod with FFmpeg + curl + socat + jq for in-cluster validation scripts.

---

## IVS Feature Parity Matrix (current truth)

| IVS feature                                  | Status | Notes |
|----------------------------------------------|--------|-------|
| Multi-node SFU + mesh fan-out                | ✅     | Self-healing, scales 3–10+ |
| Channel resource (CRUD, ARN, stream key)     | ✅     | matches IVS shape |
| mediasoup-client transport API per channel   | ✅     | for your own SDK-using apps |
| WHIP ingest                                  | ⚠️     | code done, validation pending |
| WHEP playback                                | ⚠️     | code done, validation pending |
| Stream-key Bearer auth                       | ✅     | basic; no JWT yet |
| Horizontal scaling (manual + HPA)            | ✅     | HPA wired, validated mesh re-form |
| Pod chaos recovery                           | ✅     | reset broadcast + eviction |
| Per-stream QoE metrics                       | ⚠️     | only basic /api/health today |
| Webhooks (stream.started/ended)              | ❌     | Phase C3 |
| JWT participant tokens (IVS Stages auth)     | ❌     | Phase C2 |
| RTMP ingest                                  | ❌     | Phase D1 |
| HLS / LL-HLS playback                        | ❌     | Phase D2/D3 |
| Recording to disk/S3                         | ❌     | Phase D4 |
| ABR / transcoding ladders                    | ❌     | Phase D5 |
| TURN/STUN for NAT traversal                  | ❌     | Phase E2 |
| TLS termination at ingress                   | ❌     | Phase E3 |
| Prometheus + Grafana                         | ❌     | Phase E4 |
| Multi-region / failover                      | ❌     | Out of scope |
| Bit-for-bit AWS SDK wire compatibility       | ❌     | Out of scope |

---

## Forward Plan

Two parallel tracks (Stages = real-time hangouts; Channels = broadcast) plus production hardening (E) that mixes in anywhere.

### Phase C — Make Stages-style production-ready (~1 day total)

**C1. Pion WHIP/WHEP test client pod** (~1 hr) ← **immediate next**
Spin up a Pion-based Go test client in the cluster. POSTs SDP offer to `/whip`, sends real RTP, verifies `/whep` returns RTP that matches. This unblocks claiming Stages "done."

**C2. JWT participant tokens** (~2 hr)
Replace bare Bearer streamKey with short-lived JWTs (HS256, 1 hr expiry). New endpoint: `POST /api/channels/:arn/participant-tokens` returns JWT. WHIP/WHEP/transport handlers accept either streamKey OR participant JWT.

**C3. Webhooks (stream.state.change)** (~2 hr)
On producer add → emit `stream.started`. On producer close → emit `stream.ended`. Configurable webhook URL per channel. Redis-backed delivery state with exponential backoff retry.

**C4. Per-stream QoE metrics** (~2 hr)
Periodic poll of mediasoup `producer.getStats()` and `consumer.getStats()`, expose jitter/RTT/packet-loss per stream. `/metrics` Prometheus endpoint per pod.

**Exit criteria**: Stages-style fully IVS-compliant — WHIP/WHEP validated end-to-end, JWT auth, webhooks firing, QoE metrics visible.

### Phase D — Channels-style broadcast (~3 days total)

**D1. RTMP ingest server** (~half day)
Embed `node-media-server` on each SFU pod (or run as sidecar). On `publish` event: validate stream key → resolve channel → spawn FFmpeg subprocess that re-muxes RTMP→RTP, pushes into a mediasoup PlainTransport, creates a Producer. Auto-fan-out via existing MeshPipeManager.

**D2. HLS playback** (~1 day)
Per active channel, spawn FFmpeg subprocess consuming a PlainTransport (RTP out) → writing `playlist.m3u8` + `.ts` segments to local emptyDir. Express serves them with proper Cache-Control + CORS. New endpoint: `GET /api/channels/:arn/hls/playlist.m3u8`.

**D3. LL-HLS** (~half day)
Incremental on D2: enable FFmpeg's partial segment output (`-hls_flags +program_date_time+independent_segments`, `-hls_init_time` etc.). Handle `_HLS_msn` blocking-query semantics in the playlist endpoint.

**D4. Recording** (~half day)
FFmpeg dual-output: same input, second muxer writes MP4 (or fragmented MP4) to local disk or S3. Triggered by channel `recordingConfiguration` field. Emit `recording.completed` webhook on stop.

**D5. ABR ladder** (~1 day)
FFmpeg encode 3 video renditions (1080/720/480) + audio-only. Master playlist with `#EXT-X-STREAM-INF` per rendition. Coordinator picks ingest SFU based on CPU headroom.

### Phase E — Production hardening (~1 day total, mix-in anytime)

**E1. Pod scale-down handling** (~2 hr)
Graceful SIGTERM: drain in-flight WHIP sessions, signal peers via reset-broadcast variant, close pipe transports cleanly.

**E2. coturn for TURN/STUN** (~2 hr)
Deploy coturn alongside; configure mediasoup `iceServers` from env. Required for clients behind symmetric NAT.

**E3. TLS at ingress** (~2 hr)
cert-manager + traefik (k3s ships traefik by default). Real https URLs so external apps can use the cluster.

**E4. Prometheus + Grafana** (~2 hr)
Replace ad-hoc `kubectl top` with persistent metrics. Pre-built dashboards for: per-pod CPU/mem, per-channel bitrate, mesh pipe count, fan-out latency.

---

## Recommended Sequencing

| Goal                          | Ship order            | Time  |
|-------------------------------|-----------------------|-------|
| Hangouts MVP                  | C1 → C2 → C3          | ~1 day |
| Broadcast MVP                 | C1 → D1 → D2          | ~2 days |
| Hangouts production           | C1 → C2 → C3 → C4 → E2 → E3 | ~2 days |
| Full IVS parity               | All of C + all of D + E1 + E3 | ~5–6 days |

---

## Non-Goals

- Multi-region failover, geo-routing — out of scope for "local."
- Bit-for-bit AWS SDK wire compatibility.
- DRM / token-protected playback beyond signed URLs.

---

## Immediate Next Step

**Phase C1: Pion WHIP/WHEP test client pod.** Without it the WHIP/WHEP code we already wrote is unverified, which means we can't claim Stages done — and everything downstream (JWT, webhooks, QoE) builds on that confidence.
