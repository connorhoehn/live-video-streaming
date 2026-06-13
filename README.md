# live-video-streaming

A self-hosted, IVS-shaped live video cluster — the planned AWS-IVS
replacement for [`videonowandlater`](https://github.com/connorhoehn/videonowandlater)
and other consumers that want to drop their AWS IVS bill without
rewriting their player code.

## 1. What this is

**Strategic role.** This repo is infrastructure: the streaming-backend
substitute for AWS IVS. The HTTP / WebSocket surface (channels, stream
keys, WHIP/WHEP, HLS, recording, IVS Chat, timed metadata) is the
contract. New consumers use `@connorhoehn/lvs-client` (LVS-native
TypeScript SDK at `packages/lvs-client/`). One deprecated drop-in shim
remains for back-compat with existing AWS-IVS-shaped consumers:
`web-broadcast-shim/` (gateway + OrgIQ migration tracked as hub#1190).

**Dependencies.** Consumes [`distributed-core`](../distributed-core)
for cluster membership, channel-ownership routing, and leader election
(integration in progress; see `docs/proposals/distributed-core-integration/`).
No AWS dependencies in the data path.

**How it's built.** A horizontally-scalable WebRTC SFU built on
mediasoup, fronted by an HTTP API modeled on AWS IVS (channels, stream
keys, WHIP/WHEP, HLS, recording). Each pod runs the full data plane:
WHIP ingest, WHEP playback, an HLS muxer (with optional LL-HLS and
ABR), recording to local disk or S3, IVS-Chat-compatible WebSocket,
RTMP ingest, and timed-metadata injection (DATERANGE + in-band ID3).
Pods coordinate through Redis and form a full mesh of mediasoup
`PipeTransport`s for cross-pod fan-out, so a viewer connected to
`sfu-2` can subscribe to a publisher on `sfu-0` without leaving the
cluster. There is no central data-plane server — the coordinator is
for visibility only. Channels are pinned to an "owner" pod in Redis
to keep HLS / recording state on a single pod even after restarts.

## 2. Architecture

```
                          ┌──────────────┐
                          │   Browser    │
                          │  (Studio /   │
                          │   Player)    │
                          └──┬───────┬───┘
                             │       │
              WHIP/WHEP +    │       │  HLS .m3u8 / .m4s
              HTTP API       │       │  (when destination is S3,
              (ICE-TCP)      │       │   recordings come from S3)
                             ▼       ▼
   ┌─────────────────────────────────────────────────────────┐
   │                       Ingress                           │
   │                (traefik / nginx / direct)               │
   └──────────────────────────┬──────────────────────────────┘
                              │ /api/*  /admin/*  /ui/*
                              ▼
            ┌─────────────────────────────────────┐
            │   SFU pod  (StatefulSet sfu-0..N)   │
            │  ┌───────────────────────────────┐  │
            │  │ Express  ──  /api/channels    │  │
            │  │           ── /api/.../whip    │  │
            │  │           ── /api/.../whep    │  │
            │  │           ── /api/.../hls/... │  │
            │  │ mediasoup Worker + Router     │  │
            │  │ HLS muxer  /  Recorder (ffmpeg)│  │
            │  │ MeshPipeManager               │  │
            │  └───────────────────────────────┘  │
            └────┬───────────┬──────────┬─────────┘
   PipeTransport │           │ Redis    │ Prom scrape
   (cross-pod)   ▼           ▼          ▼
        ┌────────────┐  ┌─────────┐  ┌────────────┐
        │  sfu-1..N  │  │  Redis  │  │ Prometheus │──► Grafana
        │ (full mesh)│  │ (state) │  │            │
        └────────────┘  └─────────┘  └────────────┘
                              ▲
                              │ owner pin, recordings,
                              │ active-nodes, webhooks
                              │
                  ┌───────────┴────────────┐
                  │      Coordinator       │
                  │  (visibility only;     │
                  │   not in data path)    │
                  └────────────────────────┘

                ┌────────────────────────────────────┐
                │ Optional TURN relay (strict NAT)   │
                │      coturn (UDP/TCP 3478)         │
                └────────────────────────────────────┘
                              ▲
                              │ ICE relay candidates
                              │ when ICE_TRANSPORT_POLICY=relay
                              │ or direct UDP fails
                              │
                          Browser
```

Key invariants:

- The browser talks to **one** SFU pod over WHIP/WHEP. ICE-TCP on port
  `40001` is the fallback when UDP `40000` is blocked.
- Cross-pod traffic uses mediasoup `PipeTransport`s (UDP between pods).
  See `src/mesh/MeshPipeManager.js`.
- Redis (default `:6377` locally) holds: channels, stream keys, owner pin
  per channel, active-nodes list, webhook retry queue, recording metadata.
- coturn is optional. EC2 deployments expose it via NLB; local dev runs it
  on the host network.

## 3. Component map

| Path                                        | Purpose                                                          |
|---------------------------------------------|------------------------------------------------------------------|
| `src/server.js`, `src/app.js`               | Process entry + Express wiring                                   |
| `src/api/`                                  | Express route handlers (channels, transports, mesh, metrics, …)  |
| `src/api/admin/`                            | `/api/admin/*` ops endpoints (Prune, debug)                      |
| `src/managers/`                             | Long-lived state (`RouterManager`, `RoomManager`, `PeerManager`) |
| `src/mesh/`                                 | Pod-to-pod pipe transport setup + lifecycle                      |
| `src/whip/`                                 | WHIP SDP parsing / answering (uses `sdp-transform`)              |
| `src/recording/RecordingManager.js`         | ffmpeg-driven recording pipeline (local + S3)                    |
| `src/hls/`                                  | HLS muxer, LL-HLS partials, ABR ladder                           |
| `src/rtmp/`                                 | RTMP ingest bridge (`node-media-server` + ffmpeg)                |
| `src/observability/`, `src/exporters/`      | Prometheus metrics, optional CloudWatch exporter                 |
| `src/auth/`                                 | JWT + stream-key bearer auth                                     |
| `src/ws/`, `src/websocket/`                 | WebSocket push (channel events, chat)                            |
| `src/dvr/`, `src/taps/`, `src/thumbnails/`  | Phase-F extensions (DVR playlists, audio taps, thumbnails)       |
| `src/services/`, `src/storage/`             | Webhook delivery + storage abstractions                          |
| `ui/`                                       | React + Vite SPA (Admin Dashboard — Cluster, Integration-health) |
| `k8s/base/`                                 | Environment-neutral kustomize base                               |
| `k8s/overlays/local/`                       | Colima / Tilt overlay (host-network coturn, ICE-TCP=127.0.0.1)   |
| `k8s/overlays/ec2/`                         | EKS overlay (per-pod EIPs, ingress-nginx, NLB coturn)            |
| `hack/`                                     | `dev-up.sh`, `doctor.sh` — the only scripts you need day-to-day  |
| `scripts/validate-*.sh`                     | Black-box integration tests                                      |
| `Tiltfile`                                  | Builds, deploys, port-forwards, live-reloads everything          |
| `packages/lvs-client/`                      | LVS-native TypeScript SDK (`@connorhoehn/lvs-client`)            |
| `web-broadcast-shim/`                       | AWS IVS Web-Broadcast drop-in (deprecated, hub#1190)             |
| `wcli/`                                     | Go-based WHIP publish CLI used by validation scripts             |
| `ROADMAP.md`, `k8s/README.md`               | Phase tracker; deployment matrix                                 |

## 4. Local dev setup

### Prereqs

```bash
# All four must be on PATH. Versions tested: Docker 24+, Colima 0.6+, Tilt 0.33+, kubectl 1.28+.
brew install colima docker tilt kubectl
```

### Bootstrap

```bash
# Colima provides the Kubernetes API and the docker daemon Tilt builds against.
colima start --kubernetes
```

### Git hooks (optional)

```bash
# Install pre-push hook to catch TypeScript errors before pushing
ln -sf ../../scripts/pre-push-hook.sh .git/hooks/pre-push
```

The hook runs `npm run typecheck` in the `ui/` directory to catch type errors
that were removed from the Docker build (hub#1123) but should still be validated.

### Run

```bash
# Single entry point. Wraps `tilt up --port=10380` plus a friendly banner.
./hack/dev-up.sh
```

Tilt builds the SFU image, applies the manifests in `k8s/` directly (the
overlays under `k8s/overlays/` are additive and not yet wired into the
Tiltfile — see `k8s/README.md`), starts `kubectl port-forward` for HTTP
(`3901:3001`) and ICE-TCP (`40001:40001`) pinned to `pod/sfu-0`, and
launches Vite for the React SPA.

### Verify

```bash
# Catches the silent misconfigurations that waste hours (PFs aimed at the wrong pod, dead PFs, 404s on JS modules).
./hack/doctor.sh
```

### URLs

| URL                                  | What                                              |
|--------------------------------------|---------------------------------------------------|
| `http://localhost:10380`             | Tilt UI                                           |
| `http://localhost:5199/ui/`          | React SPA, Vite dev server (HMR)                  |
| `http://localhost:3901/ui/`          | React SPA served from the SFU pod (prod-style)    |
| `http://localhost:3901/api/health`   | Per-pod health (returns `nodeId`)                 |
| `http://localhost:3000`              | Grafana (`sfu-overview` dashboard)                |
| `http://localhost:9090`              | Prometheus                                        |

`ADMIN_TOKEN` defaults to `admin`. Pass it as `Authorization: Bearer admin`
to the `/api/*` routes.

## 5. Testing

All scripts are black-box and run against the local cluster.

```bash
# End-to-end recording: WHIP publish -> wait -> verify MP4 lands and is non-empty.
./scripts/validate-recording.sh
```

```bash
# Cross-pod fan-out: publisher on sfu-0, subscriber on sfu-2, assert RTP arrives.
./scripts/validate-fanout.sh
```

```bash
# Mediasoup data-plane sanity: producer/consumer pair, RTCP feedback, packet counts.
./scripts/validate-dataplane.sh
```

```bash
# Channel owner pin: kill the owner pod, ensure new ingest re-pins atomically in Redis.
./scripts/validate-channel-pinning.sh
```

```bash
# Run the full validation matrix (recording, fanout, HLS, ABR, etc.). Used as the post-merge smoke.
./scripts/validate-all.sh
```

There is no `validate-full-lifecycle.sh` in the repo today; `validate-all.sh`
is the closest equivalent.

## 6. Environment matrix

Mirrors `k8s/README.md`:

| Setup                | Announced UDP IP | Announced TCP IP | coturn        | Notes                                                          |
|----------------------|------------------|------------------|---------------|----------------------------------------------------------------|
| Local (Colima)       | pod IP           | `127.0.0.1`      | hostNetwork   | Requires `kubectl port-forward pod/sfu-0 40001:40001` (Tilt)   |
| EC2 single-pod       | pod EIP          | pod EIP          | LoadBalancer  | Browsers reach the SFU directly over UDP in most cases         |
| EC2 multi-pod        | per-pod EIP      | per-pod EIP      | LoadBalancer  | One pre-allocated EIP per StatefulSet ordinal; IRSA required   |
| EC2 strict NAT       | per-pod EIP      | per-pod EIP      | LoadBalancer  | `ICE_TRANSPORT_POLICY=relay` forces the browser through coturn |

EC2 prerequisites (EIP allocations, ingress-nginx, cert-manager, IAM/IRSA
for `ec2:Associate/DisassociateAddress`) are listed in `k8s/README.md`.

## 7. Config reference

The most important env vars on the SFU pod. Defaults applied in
`k8s/base/sfu.yaml`; per-environment overrides live in
`k8s/overlays/{local,ec2}/sfu-env-patch.yaml`.

| Env var                              | Purpose                                                                  |
|--------------------------------------|--------------------------------------------------------------------------|
| `NODE_ID`                            | Stable pod identity. Set from `metadata.name` (e.g. `sfu-0`).            |
| `MEDIASOUP_ANNOUNCED_IP`             | The IP advertised in ICE candidates over UDP. Pod IP locally; EIP on EC2.|
| `MEDIASOUP_ANNOUNCED_IP_TCP`         | Separate TCP candidate IP. `127.0.0.1` locally (port-forward); EIP on EC2.|
| `MEDIASOUP_RTC_PORT`                 | UDP port for ICE/DTLS/RTP (default `40000`).                             |
| `MEDIASOUP_RTC_TCP_PORT`             | TCP port for ICE-TCP (default `40001`). Used when UDP is blocked.        |
| `MEDIASOUP_DTLS_CERTIFICATE_FILE`    | Path to DTLS cert inside the pod. Mounted from `dtls-cert` Secret.       |
| `MEDIASOUP_DTLS_PRIVATE_KEY_FILE`    | Path to DTLS key. Same Secret.                                           |
| `TURN_URL` / `TURN_USER` / `TURN_PASS` | Server-internal TURN. Not exposed to browsers.                         |
| `TURN_PUBLIC_URL` / `TURN_PUBLIC_USER` / `TURN_PUBLIC_PASS` | Browser-facing TURN. Returned by `/api/ice-servers`. |
| `ICE_TRANSPORT_POLICY`               | `all` (default) or `relay` to force browsers through coturn.             |
| `HLS_ABR_ENABLED`                    | `true` enables the multi-rendition (1080/720/480 + audio) ladder.        |
| `REDIS_URL`                          | e.g. `redis://redis:6379`. Source of channels, owner pins, mesh state.   |
| `ADMIN_TOKEN`                        | Bearer token for `/api/admin/*`. Default `admin` in dev.                 |

## 8. Troubleshooting

```bash
# First step for every "it broke" report: it diagnoses 90% of dev-loop issues without grep-ing logs.
./hack/doctor.sh
```

| Symptom                                                    | Likely cause                                                                                          | Fix                                                                                       |
|------------------------------------------------------------|-------------------------------------------------------------------------------------------------------|-------------------------------------------------------------------------------------------|
| "Failed to fetch" on the Recordings tab                    | HTTP port-forward (`3901:3001`) died silently                                                          | Run `./hack/doctor.sh`. If red, restart Tilt.                                              |
| Studio shows "live" indicator but no bytes flow             | TCP port-forward `40001` is targeting a pod that isn't the channel owner                              | Restart Tilt to re-pin both port-forwards to `pod/sfu-0`.                                  |
| Nodes panel shows "unreachable" ghost pods                  | Stale entries in Redis active-nodes from previous Tilt runs                                           | Click "Prune" in the Nodes tab (calls `/api/admin/prune-nodes`), or `redis-cli FLUSHDB`.   |
| Pod crashlooping with `MODULE_NOT_FOUND`                    | ConfigMap `subPath` mount is missing — Colima caps subPath ConfigMap mounts at six                    | Inspect `cleanup-configmap-report.md` (if present); roll a ConfigMap entry off the pod.   |
| `/api/health` returns the wrong `nodeId`                    | Multiple stray `kubectl port-forward` processes from a previous session                                | `pkill -f 'kubectl port-forward'` then `tilt up`.                                          |
| WHIP returns 200 but ICE never completes                   | Browser is on a network blocking UDP `40000`; ICE-TCP `40001` not reachable                            | Confirm port-forward `40001:40001` open; for EC2 strict NAT set `ICE_TRANSPORT_POLICY=relay`.|
| Recordings produce 0-byte MP4                               | Keyframe never requested, or ffmpeg buffered final packets at exit                                    | Both fixed in current code (see `src/recording/RecordingManager.js` — requestKeyFrame + `flush_packets`). |
| Grafana iframe blank in dashboard                           | `GF_SECURITY_ALLOW_EMBEDDING` not set                                                                  | Already on in `k8s/grafana.yaml`; if you patched the manifest, restore.                    |

## 9. Roadmap

Tracked in detail in `ROADMAP.md`. High-level status:

### Wave 6: distributed-core flip complete (2026-05-21)

All IVS-parity gaps closed and the `USE_DISTRIBUTED_CORE` feature flag was permanently removed — distributed-core is now the only coordination mode. Every previously-gated subsystem (RecordingGc, ChannelReaper, PipePullHandler, ChannelOwnershipRouter) is always active. The `LeasedKVLock` election model replaced the SETNX-backstop approach for singleton workers, giving recording-gc and channel-reaper proper leader election with heartbeat health metrics. `hack/RUNBOOK-DCORE-FLIP.md` is archived; the flip is done and irreversible.

### Wave 7: production hardening shipped (2026-06-07 – 2026-06-11)

Observability and operational hardening across the integration loop with `websocket-gateway`:

- **Debug auth gate** (`OPS_TOKEN`): `/api/debug/*` endpoints now require `Authorization: Bearer <OPS_TOKEN>` (separate from `ADMIN_TOKEN`), gating diagnostic access without blocking lifecycle endpoints.
- **WHIP drain guard**: `POST /api/admin/lifecycle/drain` is idempotent and blocks new WHIP/WHEP admits before SIGTERM arrives, preventing 503 flaps during rolling restarts.
- **`ADMIN_TOKEN` vs `OPS_TOKEN` split**: admin lifecycle + channel operations use `ADMIN_TOKEN`; read-only debug/diagnostic endpoints use `OPS_TOKEN`, reducing blast radius of token exposure.
- **WHEP latency histogram** (`sfu_whep_duration_seconds`): full WHEP path is now instrumented end-to-end (auth → transport create → consumer wiring → ICE negotiation), mirroring the WHIP SLI and powering the `SfuWhepSuccessRateLow` alert.
- **5 new runbooks** shipped: `RUNBOOK-POD-DRAIN.md`, `RUNBOOK-PROXY-HOP-ERRORS.md`, `RUNBOOK-CLAIM-REDIRECT-LOOPS.md`, `RUNBOOK-ADMISSION-REDIRECT-CHAIN.md`, `RUNBOOK-RECORDING-FINALIZE.md`. See `docs/runbooks/INDEX.md` for the full alert→runbook map.

- **Done**: Phase 1 (dev loop with Tilt + Colima), Phase 2 (EC2 baseline +
  per-pod EIPs), Phase 3 (channel owner pinning in Redis), Phase 5
  (`prom-client` + Grafana dashboard), Phase 7 (partial Phase-F features:
  recording, taps, thumbnails, DVR), Phase 8 (React SPA scaffold under
  `ui/`).
- **Open**:
  - Phase 4 — structured logging (in progress: pino seam at `src/log.js`,
    `src/workers/recording-gc.js` migrated; remainder per-subsystem).
    Original goal: replace ad-hoc `console.log` with a
    JSON-emitting logger, propagate request IDs).
  - Phase 6 — CI (run `scripts/validate-all.sh` against an ephemeral
    cluster on every PR).
  - Phase 9 — auth hardening (move JWT from HS256 to RS256 + JWKS, real
    admin auth instead of a shared `ADMIN_TOKEN`).
  - Phase 10 — scale hardening (HPA tuning, mesh backpressure, recording
    streaming-uploads to S3 instead of upload-on-close).

See `ROADMAP.md` for the IVS feature-parity matrix and Phases F/G
(extensions and IVS-tools compatibility shims).
