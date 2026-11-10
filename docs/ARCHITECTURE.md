# Architecture

This is a map of the LVS server for an engineer who is new to the code. It describes the working tree as of commit `6004a20` plus the uncommitted work present when it was written. Where a behaviour is still being changed (WHIP/WHEP handlers, rate limiting, the recording manager), it is described at the level of what the module is for rather than how each line works.

For configuration see [CONFIGURATION.md](CONFIGURATION.md). For the operator view see [adopting-lvs.md](adopting-lvs.md). Open problems are tracked in [BACKLOG.md](BACKLOG.md).

## 1. What the system is

LVS is a self-hosted clone of AWS IVS built on mediasoup. One Node.js process ("pod" in Kubernetes, "node" in the cluster code) is an SFU plus an HTTP and WebSocket API. Several pods form a cluster through the `distributed-core` library (dcore) and a shared Redis.

It exposes three surfaces that mirror IVS:

- **Channels (low-latency streaming).** A channel has an ARN and a stream key. A publisher sends media with WHIP (`POST /api/channels/:arn/whip`); viewers receive it with WHEP (`POST /api/channels/:arn/whep`) or HLS (`GET /api/channels/:arn/hls/playlist.m3u8`). Channels can be recorded, thumbnailed and tapped out to external sinks.
- **Stages (real-time, multi-party).** A stage is a channel with several publishers. Participants get short-lived stage tokens, publish and subscribe over WHIP/WHEP, and open a stage WebSocket (`/api/channels/:arn/ws`) that pushes `producer.added`, `producer.removed` and `participant.left` frames. `POST /api/stages` and `/api/sessions` are the IVS-style and the platform-api-style ways to create one. Stages are not a separate stored resource: `CreateStage` mints an ARN and a channel (BACKLOG IVS-1).
- **Chat.** An IVS Chat-compatible WebSocket at `/api/channels/:arn/chat/socket`, authenticated with chat tokens, with history and cross-pod fan-out in Redis.

The code is in `src/`. `packages/lvs-client` is the JavaScript SDK (WHIP/WHEP, stage socket), `packages/lvs-react` wraps it in React hooks, `ui/` is the admin SPA, and `web-broadcast-shim/` is a deprecated IVS-SDK lookalike.

## 2. What runs where

### Inside one SFU pod

`src/server.js` starts tracing (a no-op unless `OTLP_ENABLED=1`), builds `Application` (`src/app.js`) and installs the signal handlers. `Application.initialize()` runs, in order: mediasoup workers, in-process managers, services (Redis, stores, recording, HLS), the cluster, then the HTTP servers.

One process holds:

- **The HTTP API** (Express) on `PORT` (default 3001). Routes are mounted under `/api` by `src/handlers/api/index.js`; the channel routes live in `src/api/channels/` with the WHIP handler inlined in `src/api/channels/index.js` and WHEP in `whep.js`. There is no app-wide JSON body parser on purpose: each route mounts its own parser with its own size limit. `/ui` serves the admin SPA from `public/ui`.
- **mediasoup workers**, one per CPU by default (`MEDIASOUP_WORKERS`), managed by `src/managers/WorkerPool.js`. Each worker has a router and a `WebRtcServer` on fixed UDP/TCP ports. A dead worker is respawned with backoff; liveness fails once retries are exhausted. `TransportManager` creates WebRTC transports; `RoomManager` tracks rooms (one per channel ARN) and their participants.
- **The stage WebSocket** (`src/ws/stageWsServer.js`) and **the chat WebSocket** (`src/chat/chatWsServer.js`), both attached to the same HTTP server through `upgrade` handlers on disjoint paths. A Socket.IO server (`src/websocket/index.js`) remains only for the admin dashboard's cluster event stream and requires the admin token.
- **A dcore cluster member** (`src/services/cluster-adapter.js`): TCP gossip on port `4100 + (PORT - 3000)`, so 4101 for the default port, plus peer messaging between pods.
- **ffmpeg child processes**: one per channel for HLS (`src/hls/HlsMuxer.js`), one per recording or per recorded participant (`src/recording/RecordingManager.js`), short-lived ones for thumbnails (`src/thumbnails/ThumbnailManager.js`), compose jobs and tap pipelines (`src/taps/TapManager.js`). Media reaches them over mediasoup plain or direct transports and local UDP.
- **Background loops**: recording and HLS tick loops, a transport reaper, QoE collection, webhook retry, peer-load publishing every 5 seconds, a rebalancer every 30 seconds, and whichever cluster singletons this pod currently leads (section 6).

### Other components

- **Redis** (`k8s/base/redis.yaml`, service port 6377). It holds nearly all shared state: channel records and stream keys, sessions, channel-ownership and singleton leases, the recordings index, chat history and pub/sub, webhook subscriptions and retry queues, upload-retry queues, rate-limit counters, deny lists, viewer counts and peer load. The process keeps one Redis client for its lifetime and reconnects forever; readiness fails while Redis is down.
- **coturn** (`k8s/base/coturn.yaml`): a TURN relay on 3478/5349. It authenticates with a shared secret (`use-auth-secret`); the SFU mints time-limited credentials from the same secret at `GET /api/ice-servers`, and only for a caller presenting a valid stage token.
- **Prometheus, Alertmanager and Grafana** in `k8s/base`. Prometheus scrapes `/api/metrics` with the admin token.
- **`services/live-captions`** (Python): receives 200 ms PCM chunks from an LVS `webhook-pcm` tap, runs faster-whisper per speaker and publishes captions to Redis on `captions:<channelArn>`. Callers must send `X-Live-Captions-Secret`. No consumer of that Redis channel exists in this repo.
- **`services/transcription-worker`** (Python): long-polls the message-queue service for `transcription-job-queued`, downloads each participant's recording, transcribes it, writes `transcript.json` to storage and publishes `transcription-transcript-ready`. Neither Python service is deployed by any manifest or the Tiltfile in this repo.
- **Sibling services, as far as this repo shows them:**
  - **platform-api** is the main caller. It uses `/api/sessions` with `LVS_SERVICE_TOKEN` to create and join calls (LVS has no lobby rules of its own; platform-api decides who may join), calls channel routes with the admin token, proxies playback-token requests for browsers, and receives LVS webhooks. On `recording.completed` it publishes the transcription job.
  - **The WebSocket gateway** (WSG, in `realtime-examples`) is the browser-facing app. Its frontend calls the SFU directly for WHIP/WHEP and the stage socket, and it injects a `traceparent` header on its SFU calls.
  - **The message queue** (sibling `message-queue` repo) is an HTTP queue service used between platform-api and the transcription worker. LVS can publish to it directly only if `LVS_TRANSCRIPTION_MQ_URL` is set; by default LVS's own enqueuer writes to a Redis list that nothing reads (`src/recording/TranscriptionJobEnqueuer.js` explains this).
  - **event-catalog**: at boot LVS registers the event types it emits with `EVENT_CATALOG_URL`, best effort. Events do not flow through the catalog.

## 3. Publish and view paths

### Channel ownership

Every channel has one owner pod at a time. Ownership has two layers:

- **The dcore registry.** `ChannelOwnershipRouter` (`src/cluster/channel-ownership-router.js`) records `channels:<arn>` in dcore's `ResourceRouter`, a CRDT entity registry replicated by gossip. This is what other pods consult to find the owner.
- **A fenced lease in Redis.** `ChannelRouter` (`src/cluster/ChannelRouter.js`) holds a dcore `FencedLease` per channel at `lvs:lock:channel-owner:<arn>`, with a monotonic fencing token at `lvs:lock:channel-owner:<arn>:fence` (TTL 30 s, renewed). The pod answers "I own this" only while its lease is live. Every ownership-guarded write carries the token: the WHIP handler calls `checkWrite` before creating producers, and mesh-pipe produce requests carry it so a stale owner's writes are refused after a failover.

When a pod dies, dcore's failure detector (about 6 s) marks it dead and the registry entry is orphaned; the orphan handler tears down that owner's mesh pipes. Media sessions on the dead pod are lost; clients must reconnect.

### How a request reaches the owner

The channels router starts with a pre-route middleware (in `src/api/channels/index.js`) that applies to a fixed list of paths, `OWNED_PATTERNS`: WHIP and its resource URL, WHEP and its resource URL, participant DELETE, the recordings list and live state, recording config, thumbnails and thumbnail config, taps, DVR, and compose. For those paths it looks up the owner and, if another pod owns the channel and that pod is alive, answers **307** with `Location: /api/proxy/<ownerNodeId>/api/channels/...`. It skips the redirect when Redis is down, when the request is a verified inter-pod hop, or when the client sends `X-SFU-Direct: 1` (a local-dev escape hatch). If the registry names an owner that is not in the alive set, it falls through and handles the request locally.

`/api/proxy/:nodeId/*` (`src/api/proxy.js`) runs on whatever pod the client reaches and forwards the request to the named pod. It vouches for the hop with signed headers (`X-Sfu-Proxied`, `X-Sfu-Hop-Signature`; `src/cluster/interPodHop.js`) only when its own view agrees that the target owns the channel. Signatures use `LVS_PICKOFF_SECRET`; without it no hop marker is ever trusted and the receiver routes the request like a fresh one. If the target is unreachable the proxy answers 503 with `Retry-After`.

Routes outside `OWNED_PATTERNS` (chat, tokens, channel reads, HLS, `/stream`) run on any pod. HLS does its own check: a non-owner answers 307 with a JSON body and no `Location` header.

### Publish (WHIP)

```mermaid
sequenceDiagram
  participant C as Publisher
  participant A as Pod A (any)
  participant B as Pod B (owner)
  participant R as Redis
  C->>A: POST /api/channels/:arn/whip (SDP offer)
  alt another live pod owns the channel
    A-->>C: 307 /api/proxy/B/api/channels/:arn/whip
    C->>A: POST /api/proxy/B/... (to any pod)
    A->>B: forwarded, signed hop headers
  else no owner, or this pod owns it
    Note over A: handled here (A acts as B below)
  end
  B->>B: draining? → 503. Auth: stream key / publisher stage token / admin token
  B->>R: claim: FencedLease lvs:lock:channel-owner:arn (+ fence token)
  B->>B: idempotency key, admission gate, quota, identity and deny-list checks
  B->>B: fence check, create WebRtcTransport, produce per m-line
  B-->>C: 201 SDP answer, Location /api/channels/:arn/whip/:transportId
  B--)B: side effects: stage-WS producer.added, mesh fan-out,<br/>HLS + thumbnail + recording requests, webhooks
```

Step by step, inside the WHIP handler:

1. **Drain check.** A draining pod answers 503 with `Retry-After: 15`.
2. **Auth.** The admin token, the channel's stream key, or a stage token with role `publisher` for this ARN. A stage token can only publish under its own identity.
3. **Claim.** `ChannelRouter.claim()` takes the lease. With no verified placement hop it may instead decide a less-loaded peer should own the channel and proxy the request there (load-aware placement, at most `MAX_PLACEMENT_HOPS` hops). That redirect requires a signable hop, so it only happens when `LVS_PICKOFF_SECRET` is set.
4. **Guards.** An `Idempotency-Key` header replays a cached 201 or returns 409 on a body mismatch. The admission gate (`ADMISSION_GATE_CAPACITY`, default 100 in-flight negotiations) refuses with 503 or, if enabled, a 307 "pickoff" to a peer with headroom. The stream quota, the deny list and the publisher identity are checked.
5. **Transport and producers.** The fencing token is checked, a WebRTC transport is created on the room's worker, and one producer is created per offered m-line. An unsupported codec is a 406.
6. **Side effects** for each producer: a `producer.added` frame to stage sockets on every pod, mesh fan-out to peers, `ThumbnailManager.ensureChannel` and `HlsMuxer.requestChannel` for video, `stream.started` and `session.created` webhooks, and `RecordingManager.requestChannel` + `startRecording` once all producers exist.
7. **Answer.** 201 with the SDP answer and a `Location` resource URL. `DELETE` on that URL tears the session down; `PATCH` carries trickle ICE and ICE restarts (keyed by ETag).

### View (WHEP)

WHEP takes any credential for the ARN when `WHEP_REQUIRE_AUTH` is on (the default): a stage token of either role, the stream key, the admin token, or a playback token. A private channel (`type: PRIVATE` or `authorized: true`) also passes through `playbackAuth`. A draining pod answers 503 with `Retry-After: 5`.

In practice **every WHEP request ends on the owner pod**: the pre-route middleware redirects it there, and the WHEP handler on a non-owner proxies to the owner unless it already has a mesh-piped copy of the producer. The viewer's transport is created on the owner, so the viewer's media flows to and from the owner's announced IP.

### Media across pods (mesh pipes)

`src/mesh/MeshPipeManager.js` connects pods with mediasoup `PipeTransport`s bound to worker 0's router. Control messages go over dcore peer messaging (`mesh.pipe.handshake`, `mesh.pipe.produce`, `mesh.pipe.reset`, `mesh.pipe.close`). When a producer is created, `fanOutProducer` pipes it to peers; it targets the pods that `RoomMembership` lists as having viewers of the channel, and fans out to every peer when that list is empty. Receivers keep a per-room fencing high-water mark, so a superseded owner's piped producers are retired when a newer owner pipes the room. Idle pipes are closed after `MESH_PIPE_IDLE_TTL_MS` (5 minutes).

Because WHEP is routed to the owner, production viewers rarely consume through a pipe (BACKLOG SCALE-1). Pipes matter when ownership moves while the publisher stays put (the rebalancer transfers ownership of channels on overloaded pods), for the `X-SFU-Direct` path, and for recording, HLS and taps when the producer is not local.

## 4. Cluster membership and singletons

Membership comes from dcore gossip (`SEED_NODES`, e.g. `sfu-0.sfu:4101,...`). If `SEED_NODES` is unset the process falls back to the seed list in `config.json` (`localhost:4110-4112`); set it to an empty string for a true single node. Each pod stamps its browser URL and ICE TCP address into gossip metadata, which `GET /api/route/:arn` and `GET /api/cluster/topology` read.

Each pod also writes a load summary to Redis every 5 s (`src/cluster/peerLoad.js`). dcore's `RebalanceManager` uses it every 30 s to move channel ownership off a pod whose egress is more than 30 % above the cluster mean.

Cluster-wide singletons run on exactly one pod each. `SingletonManager` (`src/cluster/singletons.js`) holds a `FencedLease` per group in Redis at `singleton:<group>` (TTL 15 s, retried every 5 s); a leader whose renewals stop landing fences itself and stops its worker. The groups:

| Group | Worker | Runs when |
|---|---|---|
| `recording-gc` | `src/workers/recording-gc.js`: deletes recordings older than `RECORDING_TTL_DAYS` (30) from storage and the index | `RECORDING_GC_ENABLED` (default true) |
| `channel-reaper` | `src/workers/channel-reaper.js`: deletes ghost channels (no live owner, no live session, older than 4 h) and releases "zombie" ownership | always |
| `room-membership-sweeper` | removes dead pods from the per-channel viewer sets | `RM_DEAD_POD_SWEEP_ENABLED` (default true) |
| `recording-sweeper` | marks recordings orphaned by a dead pod as `failed:incomplete` | `RECORDING_CRASH_RECOVERY_ENABLED=true` (default off) |
| `metrics-aggregator` | CloudWatch exporter | never: the exporter is not constructed |

## 5. Recording and HLS

### Recording

`RecordingManager` (`src/recording/RecordingManager.js`) records on the pod where the producers are. A tick loop every 3 s starts recordings for channels that asked for one and stops recordings whose channel has no producers left. Whether a channel records, and how, comes from its `recordingConfiguration` and `recordingProfile` (`hangout`, `broadcast`, `dm`, `none`, `custom`), resolved through `@connorhoehn/event-catalog`. `startWhenParticipants: 2` delays the start until a second person publishes.

There are two modes:

- **Single file.** One ffmpeg per channel. RTP reaches it from a mediasoup consumer through `DirectConsumerToUdp` and local UDP, and it transcodes to H.264/AAC into one fragmented MP4 (`recording_00000.mp4`), so a file cut short by a crash is still playable. The file is uploaded when the recording stops. (`RECORDING_SEGMENT_SECONDS` is no longer read.)
- **Per peer** (`composePerPeer`, e.g. the `hangout` profile). One ffmpeg leg per participant, each encoding its own file. After the recording stops, a compose job lays the legs out in a grid with ffmpeg `xstack` into `composed.mp4`. At most `LVS_COMPOSE_MAX_CONCURRENCY` (2) compose jobs run per pod; a compose reaper re-drives jobs left `queued` or `running` by a restart.

```
 producers ──► consumer ──► DirectConsumerToUdp ──► ffmpeg ──► recording / legs on local disk
                                                                (RECORDING_DIR, /tmp/recordings)
                                                                       │
                stopRecording: SIGTERM ffmpeg, flush, integrity probe  │
                                                                       ▼
   upload to backend (local | s3) ──fail──► recording-upload-retry:<nodeId> (Redis, 5 tries)
                │                                    │ success fills in the record
                ▼                                    ▼
   record appended to Redis list recordings:<arn>  (uploadStatus pending/failed/ok)
                │
                ├── per-peer: compose job ──► composed.mp4 ──► upload
                ├── unparseable file: repair queue recording-repair:<nodeId> (ffmpeg re-mux)
                ├── webhook recording.completed (held while segment/leg uploads are pending)
                └── platform-api ──► message queue ──► transcription-worker ──► transcript.json
```

Finalizing a recording: ffmpeg gets SIGTERM and flushes, the files are probed for integrity, and the record is persisted to `recordings:<arn>` (capped at `LVS_RECORDING_LIST_MAX_ENTRIES`, 500). Storage is `local` or `s3` (`src/storage/index.js`); a channel with no S3 keys of its own uses the pod's `AWS_*` credentials. A failed upload does not delete anything: the record says `uploadStatus: pending`, the local file stays, and the per-pod retry queue retries at 5, 15, 45, 135 and 405 s. Because both queues are keyed by node id, a file left on a pod that never comes back is not retried elsewhere. Single-file segments and per-peer legs are both probed; a degraded file whose upload landed is queued for mux-repair, which can work from a copy fetched from S3 when the local file is gone. By default local files are kept after upload (`RECORDING_DELETE_LOCAL_AFTER_UPLOAD` and the local janitor are off). Playback, compose, the compose reaper, mux-repair and clips fall back to S3 when a file is not on the pod; DVR, on-demand re-compose of a released recording and the admin orphan cleanup do not yet (`docs/CONFIGURATION.md`, "Releasing local recording files").

### HLS

When a video producer appears, the WHIP handler asks `HlsMuxer` to start the channel; its 3 s tick loop starts one ffmpeg per channel once the publisher's DTLS is up. ffmpeg reads RTP described by an SDP file and writes `playlist.m3u8` and segments under `HLS_DIR` (`/tmp/hls`) on that pod. `HLS_ABR_ENABLED=true` transcodes a 1080p/720p/480p/audio ladder with x264 and writes `master.m3u8`; it is off in the base manifests. `HLS_LOW_LATENCY` advertises LL-HLS, but no partial segments are produced (BACKLOG SCALE-5). The playlist and segment routes count viewers and, for private channels, require a credential; the playlist routes also enforce the per-channel viewer quota.

## 6. Chat

`ChatHub` (`src/chat/ChatHub.js`) keeps per-channel sets of local sockets. Messages fan out across pods through Redis pub/sub and the last 100 are kept in `chat:<arn>:messages`. Chat runs on any pod; it does not go through channel ownership. The socket requires a chat token whose `arn` matches the URL (403 on the upgrade otherwise). Capabilities in the token (`SEND_MESSAGE`, `DELETE_MESSAGE`, `DISCONNECT_USER`) are checked per message. Limits in `src/chat/chatLimits.js`: 8 KiB frames, 500-character messages, a per-user send rate (burst 5, then 1/s, counted cluster-wide in Redis) and 5 sockets per user per channel per pod. Bans persist in Redis and close the banned user's sockets on every pod. Server-side events go through `POST /api/channels/:arn/chat/events`.

## 7. Tokens and credentials

| Credential | Minted by | Accepted at |
|---|---|---|
| **Admin token** (`ADMIN_TOKEN`) | Operator (Kubernetes Secret `admin-token`) | Read-only admin and debug routes, `/api/metrics`, minting chat tokens, minting playback tokens, WHIP, channel-scoped reads and most channel mutations as an operator credential, the Socket.IO dashboard. Not accepted for minting participant tokens (stream key only). Missing env → those routes answer 500. Accepted as a stage token only under `INSECURE_DEV_MODE`. |
| **Ops token** (`OPS_TOKEN`) | Operator | Mutations: channel create and delete, `/api/stages`, `/api/calls`, `/api/chat-rooms`, quotas, key rotation, disconnects, event subscriptions, webhook replay, `/api/admin/lifecycle/drain`. If `OPS_TOKEN` is unset the admin token is accepted instead, with a warning. |
| **Service token** (`LVS_SERVICE_TOKEN`) | Shared with platform-api (`VIDEO_SERVICE_TOKEN`) | The `/api/sessions` lifecycle routes only (create, join, refresh, end, by-lobby), and chat SendEvent. User tokens are refused there. |
| **Stream key** | Created with the channel (`POST /api/channels`) | WHIP, minting participant and playback tokens, publisher-only channel routes, key rotation (with the admin token). Never returned to unauthenticated readers. |
| **Stage (participant) token**: RS256 JWT, `aud: stage`, role `publisher` or `subscriber` | `POST /api/channels/:arn/participant-tokens` (stream key), `/api/sessions` create and join (service token) | WHIP (publisher role), WHEP, the stage WebSocket, `GET /api/ice-servers` (to receive TURN credentials), channel reads and recordings for its ARN. TTL capped at 14 days. |
| **Chat token**: RS256 JWT, `aud: chat` | `POST /api/channels/:arn/chat-tokens` (admin token only) | The chat WebSocket only. TTL capped at 180 minutes. |
| **Playback token**: RS256 JWT, `aud: playback` | `POST /api/channels/:arn/playback-tokens` (stream key, publisher stage token or admin token) | HLS and WHEP of private channels, recording and media reads; the only token accepted in `?token=` (media elements cannot send headers). TTL capped at 1 day. May name a `viewerId` and `viewerSessionVersion`; `POST /api/channels/:arn/viewer-sessions/revoke` (stream key, admin or ops token) refuses that viewer's tokens up to a version on every pod and closes its WHEP transports (`src/services/viewerRevocations.js`). |

All JWTs are signed with the RS256 keypair in `src/auth/keys.js`, read from `/etc/jwt-keys` (the `jwt-keys` Secret). Without the Secret each pod generates its own ephemeral keys, and tokens minted on one pod fail on another. Public keys are at `/api/.well-known/jwks.json`; `POST /api/admin/keys/rotate` adds a key and keeps the old one for `KEY_GRACE_PERIOD`. HS256 tokens are refused unless `LVS_JWT_HS256_ALLOWED=true`. Publishing can also be revoked per participant without a kick (`POST /api/channels/:arn/participants/:id/revoke-publish`, `src/services/publishControl.js`): an entry per token identity in Redis, checked on WHIP and announced to every pod, which closes its own publisher transports of that participant. Participants themselves (`GET /api/channels/:arn/participants`) are stored in Redis by the pod holding each stage socket, WHIP or WHEP connection (`src/services/participantStore.js`). Kicks and bans write a deny list in Redis that is checked on WHIP, WHEP and stage-socket subscribe, and every pod closes the kicked person's open transports and stage sockets (close code 4410); tokens have no `jti`, so a kicked user's token still works on other routes until it expires. A channel's `playbackRestrictionPolicy` (allowed origins, allowed countries read from a trusted edge header, `src/auth/playbackRestriction.js`) is checked on every WHEP and HLS request by `playbackAuth`, public channels included.

## 8. Events and webhooks

Two separate event streams leave the server:

- **Viewer count** (`src/services/viewerCounts.js`): each pod counts its committed WHEP transports and recent HLS manifest pollers per channel and writes one number per channel per tick (2 s) into `viewers:pods:{<arn>}`, a hash field per pod stamped with its write time; the total is the sum of fresh fields, so a dead pod's share lapses within seconds. Each pod pushes changed totals (rounded to three significant figures from 1000 up) to its own stage sockets (`viewer-count.changed`) and chat sockets (EVENT `viewer-count:changed`), not through `StreamEventsHub`; `deps.viewerTracker` is the read view behind `concurrent_viewers` and GetStream's `viewerCount`.
- **Stage WebSocket frames** (`StreamEventsHub`, `src/ws/streamEvents.js`): `producer.added`, `producer.removed`, `producer.state-changed`, `participant.left`, `participant.publish-revoked/granted`, `recording.*` lifecycle frames and `server.going-away`. A frame emitted on one pod reaches subscribers on other pods through dcore pub/sub, peer messaging, or both (`STREAM_EVENTS_TRANSPORT`, default `dual`; the EC2 overlay sets `peer`). Each pod keeps a short replay buffer so a reconnecting client can pass `lastEventId`.
- **Webhooks** (`src/services/webhookDispatcher.js`): `channel.created/updated/deleted`, `session.created/ended`, `stream.started/ended`, `stream.health.degraded/recovered`, `stream.thumbnail.updated`, `recording.started`, `recording.completed` and `participant.publish-revoked/granted`. Targets are the channel's `webhookUrl` and global subscriptions (`/api/event-subscriptions`, stored in Redis). Bodies are signed with `LVS_WEBHOOK_SECRET` in `X-LVS-Signature` (body only) and `X-LVS-Signature-V2` (`t=...,v1=...`, timestamp plus body), and carry a per-channel `X-LVS-Sequence`. With `NODE_ENV=production` and no secret, webhooks are not sent at all. Targets must resolve to public addresses unless listed in `LVS_WEBHOOK_ALLOWED_HOSTS`, checked again at delivery. Failures retry from the Redis ZSET `webhook:retry` (5 attempts) and then land in `webhook:deadletter`, listed and replayed under `/api/admin/webhooks/dead-letters`.

## 9. Pod lifecycle

**Boot.** Workers come up first, with a throwaway transport per worker whose ICE candidates are logged so a bad announce address shows in the first log lines. Then Redis connects (waiting up to `REDIS_INITIAL_CONNECT_WAIT_MS` and then reconnecting in the background), the cluster joins, singletons start competing, and the HTTP server listens. A bad pickoff configuration, or `LVS_AUTH_BYPASS` without `INSECURE_DEV_MODE`, stops boot.

**Probes** (`src/api/health.js`), all unauthenticated and answering only a status and a reason code:

- `GET /api/health/live` (and the legacy `GET /api/health`): every mediasoup worker answers within 1 s and no worker slot has exhausted its respawn retries. Redis is deliberately not part of liveness.
- `GET /api/health/ready`: liveness, plus all worker slots live, boot finished, cluster joined, not draining, and Redis connected and answering PING.

**Drain.** The preStop hook calls `POST /api/admin/lifecycle/drain`, which only sets the draining flag, then sleeps 5 s. On SIGTERM `createShutdownController` (`src/cluster/lifecycle.js`) sends `server.going-away` on stage sockets, releases channel ownership, waits up to `DRAIN_TIMEOUT_MS` (20 s) for client transports and recordings to reach zero, leaves the cluster, closes the stage sockets and runs `Application.shutdown()`, which finalizes the remaining recordings in parallel, stops HLS and closes the workers. A force exit fires 45 s after SIGTERM; `terminationGracePeriodSeconds` is 60. Media sessions are not moved to another pod. Details are in [runbooks/RUNBOOK-POD-DRAIN.md](runbooks/RUNBOOK-POD-DRAIN.md).

## 10. Observability

- **Metrics.** prom-client registries in `src/observability/metrics.js` (`sfu_*`), `src/observability/cluster-metrics.js` (`lvs_*`, `dcore_*`) and `src/cluster/metrics-prom.js`, all served at `GET /api/metrics`. That route requires the admin or ops token unless `INSECURE_DEV_MODE` is on. WHIP and WHEP each record one `sfu_*_duration_seconds` observation per request with an `outcome` label.
- **Alerts.** `k8s/base/prometheus-rules.yaml` covers WHIP/WHEP success rate, admission-gate saturation, HLS segments not rolling, mesh filter and pipe orphans, claim redirect loops, proxy-hop errors, slow recording finalize, worker restarts, a missing singleton leader and recording upload failures. Each alert links a runbook in `docs/runbooks/`. Alertmanager ships with a receiver that sends nothing.
- **Logs.** pino JSON to stdout (`src/log.js`), with a `subsystem` field and a per-request child logger that carries the trace id.
- **Tracing.** `src/observability/tracing.js` is a scaffold. It is off unless `OTLP_ENABLED=1`, no manifest sets that, and no collector is deployed. The `traceparent` middleware still gives every request a correlation id in the logs.
- **Debug routes** behind the admin token: `/api/debug/state`, `/api/debug/ice-config`, `/api/debug/placement`, `/api/debug/singletons`, `/api/cluster/snapshot`, `/api/cluster/topology`.

## 11. Known limits

Each of these was checked against the code on the date of writing.

- **Every viewer is routed to the publisher's pod.** WHEP is in `OWNED_PATTERNS`, so it is redirected to the owner, and the viewer's transport is created there. One channel's audience is bounded by one pod, and losing that pod drops the whole audience (BACKLOG SCALE-1).
- **Clustered pods run all media on one mediasoup worker.** `WorkerPool.resolvePlacementPolicy` forces `primary` placement (every room on worker 0) whenever seed nodes are configured, and refuses `MEDIASOUP_ROOM_PLACEMENT=spread`, because mesh pipes are bound to worker 0's router. The extra workers only help a single-node pod (BACKLOG SCALE-2). Note that leaving `SEED_NODES` unset counts as clustered, because the `config.json` fallback is non-empty.
- **HLS is served from pod-local disk.** Playlists and segments live in `/tmp/hls` on the owner. A non-owner answers 307 with no `Location` header, and HLS is not in `OWNED_PATTERNS`, so HLS behind a load balancer works only when the request happens to land on the owner (BACKLOG SCALE-3). Every video publish also starts an HLS ffmpeg whether or not anyone watches over HLS.
- **Redis is a single, non-persistent pod in the base manifests.** `k8s/base/redis.yaml` is a one-replica Deployment of `redis:7-alpine` with no volume. Channels, stream keys, the recordings index, leases and queues are all in it; replacing the pod loses them.
- **RTMP and SRT ingest are not wired.** `src/rtmp/RtmpIngestServer.js` and `src/srt/SrtIngestServer.js` exist, but nothing in `src/` requires them, and `k8s/sfu-rtmp.yaml` is in no kustomization. The SFU container declares port 1935 but nothing listens on it, and `POST /api/stages` advertises an RTMP URL if `LVS_RTMP_HOST` is set (BACKLOG SCALE-6).
- Also true today: media sessions are not migrated on drain or failure; recordings and their retry and repair queues are per pod, so a pod that never returns leaves its local files unretried; tracing is off; the Python services are not deployed from this repo.
