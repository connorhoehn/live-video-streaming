# Configuration reference

Every environment variable the code reads, with its default, what it does, and where it is set.

**How this list was produced.** A throwaway script grepped `src/`, `services/*/src`, `services/transcription-worker/scripts` and `packages/*/src` (tests excluded) for `process.env.X`, `process.env['X']`, `const { X } = process.env`, `env.X`, the helper calls that take a variable name (`flag`, `strFlag`, `parseCapEnv`, `_envBool`, `_envInt`, `_intEnv`, `_boolEnv`, `_quotaEnv`, `num`, `assertDevShortcutAllowed`, and the Python `_env`, `_env_int`, `_env_float`, `_env_list`, `boolean_env`, `os.environ`, `os.getenv`), and separately listed every variable set in `k8s/`, `.env.example`, the Dockerfiles and the Tiltfile. Defaults and descriptions were then read from the code around each match. It was generated at commit `6004a20` and updated by hand to commit `5daedc2` (the variables introduced since were found with `git diff 6004a20 5daedc2 -- src services` plus a grep of `src/` for every name read through `process.env` or an env helper, and each row checked against the reading code); other people's in-flight work may add a few variables. Count at generation: **239 variables read in code** (195 by the SFU in `src/`, the rest by the two Python services; a few are read by both). Before this document, 21 of them appeared in `.env.example` and 68 in either `.env.example` or `docs/adopting-lvs.md`; **171 were documented nowhere**.

**Reading the tables.** "Set in" names where a value is supplied: `base` = `k8s/base/sfu.yaml`, `ec2` = `k8s/overlays/ec2/*`, `local` = `k8s/overlays/local/*`, `env.example` = `.env.example`, `Dockerfile` = the SFU image. A blank means the code default applies everywhere in this repo. Booleans parsed by `flag()` accept `true`, `1`, `on`, `yes`; most others accept only `true`. Cap variables parsed by `parseCapEnv` treat `0`, `unlimited`, `none`, `off` as "no cap".

**No `.env` loader.** The server does not read a `.env` file (there is no dotenv). Export the variables in your shell, or use the npm scripts in `package.json`.

## Must set in production, and dangerous if wrong

| Variable | Why |
|---|---|
| `ADMIN_TOKEN` | Operator credential for admin, debug, metrics and most channel routes. Unset: those routes answer 500. The server refuses to start with a weak one (`admin`, under 24 characters, or fewer than 6 distinct characters) unless `INSECURE_DEV_MODE=true` outside production. It does not catch every guessable value (`changeme-changeme-changeme` passes): generate it with `hack/genadmin.sh`. |
| `OPS_TOKEN` | Credential for mutations (channel create/delete, drain, quotas, key rotation, disconnects). Unset: the admin token is accepted instead. When set, the same strength check as `ADMIN_TOKEN` (3.0.3). `k8s/base` reads it from the optional `sfu-secrets` key `ops-token`. |
| `LVS_SERVICE_TOKEN` | The only credential `/api/sessions` accepts (platform-api's `VIDEO_SERVICE_TOKEN`). Unset: `/api/sessions` answers 401 to everyone. Not set by any manifest. |
| `LVS_WEBHOOK_SECRET` | Webhook signing. With `NODE_ENV=production` (the image default) and no secret, webhooks are not sent at all. Not set by any manifest. |
| `LVS_PICKOFF_SECRET` | Signs inter-pod hops. Unset: hop markers are never trusted and load-aware placement redirects are skipped (each pod claims locally). Required if `LVS_ADMISSION_PICKOFF_307=true` (boot fails otherwise). Not set by any manifest. |
| `LVS_TURN_STATIC_SECRET` | Shared with coturn; TURN credentials are minted from it. |
| `jwt-keys` Secret (via `JWT_KEY_DIR`) | Without mounted keys each pod signs with an ephemeral key generated at boot. Pods publish their public keys to Redis (`lvs:jwks:*`), so tokens still verify on every pod, but readiness waits about 6 s longer and, without Redis as well, a pod's tokens fail everywhere else. |
| `JWT_KEYSET_MAC_SECRET` | Authenticates the shared public-key set in Redis; entries without a valid MAC are ignored. With `NODE_ENV=production` the SFU refuses to start without it (or with fewer than 32 characters); elsewhere it warns. Same random value on every pod. `k8s/base/sfu.yaml` reads it from `sfu-secrets` key `keyset-mac-secret` (required). |
| `REDIS_PASSWORD` | Redis AUTH. Unset: Redis runs without auth. `k8s/base` reads `sfu-secrets` key `redis-password` (optional) into both Redis (written to a config file on an in-memory volume, not the command line) and the SFU. |
| `INSECURE_DEV_MODE` | `true` (and `NODE_ENV` not `production`) opens: `LVS_AUTH_BYPASS`, the admin token as a stage token, CORS wildcard, unauthenticated `/api/metrics`, unsigned webhooks, live-captions without a secret. Never set in a deployed environment. |
| `LVS_AUTH_BYPASS` | Opens `/api/sessions` without the service token. Refuses to start unless `INSECURE_DEV_MODE=true` and not production. |
| `LVS_CORS_ORIGINS` | Browser origin allowlist. Unset or `*` means same-origin only, unless `INSECURE_DEV_MODE` is on, which makes both mean "any origin". |
| `WHEP_REQUIRE_AUTH` | `false` lets anyone with an ARN watch any channel over WHEP. |
| `LVS_JWT_HS256_ALLOWED` | `true` accepts HS256 tokens signed with `JWT_SECRET`, which carry no audience or issuer check. |
| `LVS_LEGACY_QUERY_TOKEN_ENABLED` | `true` accepts tokens in `?token=` on the chat socket and private playback (they end up in logs). |
| `LVS_TURN_ANONYMOUS` | `true` hands TURN relay credentials to callers with no token. |
| `LVS_WEBHOOK_ALLOWED_HOSTS` | Hostnames allowed to resolve to private addresses for webhooks and S3 endpoints. Anything listed is reachable from the pod. |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | The pod's credentials (or the SDK default chain) are used for an S3 recording destination with no keys of its own, but only on buckets listed in `RECORDING_BUCKET_ALLOWLIST` (3.0.3). Any other bucket needs the channel's own `accessKey` and `secretKey`: channel create and `PUT /recording-config` answer 403 `BUCKET_NOT_ALLOWED`, and storage refuses to build the backend. They are also only signed for the server's own endpoint (`S3_ENDPOINT`, or the AWS default): a channel without its own keys cannot set `s3.endpoint` (403 `ENDPOINT_NOT_ALLOWED`), because the endpoint decides which bucket S3 reads the request as. Recording snapshots carry no keys, so stored playback, thumbnails and GC always use the pod's credentials and need the bucket listed even for channels with their own keys. |
| `LIVE_CAPTIONS_SHARED_SECRET` | live-captions refuses to start without it unless `INSECURE_DEV_MODE=true`. |

## Variables that are read but do nothing

These are read somewhere in `src/`, but the reading module is never loaded, or the value is never used: `COORDINATION_PLACEMENT`, `COORDINATION_WAL`, `COORDINATION_RECORDINGS_S3` (flags no code consults), `COORDINATOR_URL`, `SIGNALING_SERVER` (`ConfigManager` is never required; the `constants.js` exports are unused), `CLOUDWATCH_NAMESPACE`, `CLOUDWATCH_REGION` (`CloudWatchExporter` is never constructed), `COGNITO_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` (the Cognito middleware is never mounted), `RTMPS_ENABLED`, `RTMPS_PORT`, `RTMPS_CERT`, `RTMPS_KEY` (RTMP ingest is not wired), `MAX_INGEST_BITRATE` (parsed, never enforced), and `INGEST_ENDPOINT`, `PLAYBACK_BASE` (`src/app.js` always passes explicit `http://localhost:<PORT>` values, so the environment is ignored). That is 18 variables. (`CLIP_BUFFER_MINUTES` and `RECORDING_SEGMENT_SECONDS` are no longer read at all — clips are wired and use the `CLIP_*` variables below — and `HLS_INBAND_METADATA_ENABLED` now has an effect.)

**Set but read nowhere.** No variable set for the SFU container in `k8s/` is unread. The other names that appear in `k8s/` (`GF_*`, `EXTERNAL_IP`, `LVS_TURN_REALM`, `LVS_TURN_ALLOWED_PEER_IPS`, `ALLOC_ID`, `INSTANCE_ID`, `LB_HOST`, `POD_NAME`, `TOKEN`, …) are read by Grafana, coturn or the manifests' own shell entrypoints, not by this code. `NODE_OPTIONS` and `PYTHONUNBUFFERED` are read by the runtimes. The previous `.env.example` set `INGEST_ENDPOINT` and `PLAYBACK_BASE` (no effect) and `WEB_PORT` (only used with `IS_DASHBOARD=true`); they were dropped from it along with this document.

## Cluster and routing

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `NODE_ID` | `sfu1` | Node identity: cluster member id, metrics label, per-node Redis queue keys. The trailing `-N` is used as the pod ordinal for port shifts. | SFU | base (pod name), env.example |
| `PORT` | `3001` | HTTP port. Also sets the default gossip port (`CLUSTER_PORT`) and RTC range (`MEDIASOUP_MIN_PORT`). | SFU | base, env.example |
| `CLUSTER_PORT` | `4100 + (PORT - 3000)` | Gossip TCP port. Needed only when the default is not a valid port (`PORT` above 64435); the server then refuses to start without it. | SFU | |
| `HOST` | `localhost` | Host for the default browser URL and gossip announce fallback. | SFU | base (pod IP), env.example |
| `POD_IP` | none | Preferred gossip announce address and self address in debug views. | SFU | base |
| `SEED_NODES` | `config.json` list (`localhost:4110-4112`) | Comma-separated gossip seeds. Empty string = single node. Unset falls back to `config.json`, which counts as clustered. | SFU | ec2, env.example |
| `CLUSTER_LISTEN_ADDRESS` | `0.0.0.0` | Gossip listen address. | SFU | |
| `CLUSTER_ANNOUNCE_ADDRESS` | `POD_IP`, then `HOST` | Gossip address announced to peers. | SFU | |
| `CLUSTER_PUBSUB` | `memory` | distributed-core pub/sub backend: `memory` (gossip) or `redis`. It no longer selects the coordination lock (recording start/stop, clips): that is a fenced Redis lease whenever the process has Redis, whatever this says (`src/cluster/coordination.js`). | SFU | |
| `REDIS_URL` | `redis://localhost:6377` | The shared Redis. | SFU | base, env.example |
| `REDIS_PASSWORD` | none | Redis AUTH password, added to `REDIS_URL` unless the URL already carries one. | SFU | base (`sfu-secrets` key `redis-password`, optional) |
| `REDIS_USERNAME` | none | Redis ACL user, added the same way. | SFU | |
| `REDIS_TLS` | `false` | `true` switches `redis://` to `rediss://`. | SFU | |
| `REDIS_INITIAL_CONNECT_WAIT_MS` | `5000` | How long boot waits for the first Redis connection before continuing and reconnecting in the background. | SFU | |
| `RMS_USE_INDEXES` | `false` | Read node/channel indexes instead of `KEYS` scans in the legacy mesh-state reader. | SFU | |
| `PEER_LOAD_USE_BUCKET` | `false` | Read peer load from the bucket index instead of `KEYS peer-load:*`. | SFU | ec2 (`true`) |
| `CHANNEL_STORE_USE_BUCKET` | `true` | Channel list reads the bucket index instead of `KEYS channel:*`. | SFU | |
| `TAP_MANAGER_USE_BUCKET` | `true` | Tap restore reads the bucket index instead of `KEYS tap:*`. | SFU | |
| `RM_DEAD_POD_SWEEP_ENABLED` | `true` | Singleton that removes dead pods from per-channel viewer sets. | SFU | |
| `STREAM_EVENTS_TRANSPORT` | `dual` | How stage-socket events cross pods: `pubsub`, `peer` or `dual`. | SFU | ec2 (`peer`) |
| `REBALANCE_INTERVAL_MS` | `30000` | Rebalancer pass interval. | SFU | |
| `REBALANCE_THRESHOLD_ABOVE_MEAN` | `0.30` | Move channels off a pod whose egress is this fraction above the cluster mean. | SFU | |
| `REBALANCE_MAX_TRANSFERS_PER_SECOND` | `2` | Rebalancer transfer rate limit. | SFU | |
| `ADMISSION_GATE_CAPACITY` | `100` | Concurrent WHIP/WHEP negotiations per pod; over it, 503 or pickoff. Cap syntax. | SFU | |
| `LVS_ADMISSION_PICKOFF_307` | `false` | When the gate is full, 307 the client to a peer with headroom instead of 503. Needs `LVS_PICKOFF_SECRET`. | SFU | |
| `LVS_ADMISSION_PICKOFF_WHIP` | `true` (if master on) | Per-route switch for the pickoff on WHIP. | SFU | |
| `LVS_ADMISSION_PICKOFF_WHEP` | `true` (if master on) | Per-route switch for the pickoff on WHEP. | SFU | |
| `LVS_PICKOFF_SECRET` | none | HMAC secret for pickoff tokens and inter-pod hop signatures. | SFU | |
| `MAX_PICKOFF_HOPS` | `2` | Pickoff redirects allowed before falling back to 503. | SFU | |
| `PICKOFF_MIN_HEADROOM_PCT` | `25` | A peer is a pickoff target only if its CPU is at most 100 minus this. | SFU | |
| `PICKOFF_GOSSIP_FRESHNESS_MS` | `15000` | Ignore peer-load entries older than this for pickoff. | SFU | |
| `CHANNEL_REAPER_TICK_MS` | `300000` | Ghost-channel reaper interval (singleton). | SFU | |
| `CHANNEL_REAPER_OLDER_THAN_MS` | `14400000` (4 h) | Minimum age before an ownerless channel is reaped. | SFU | |
| `CHANNEL_REAPER_LIMIT` | `500` | Channels examined per reaper pass. | SFU | |
| `CHANNEL_REAPER_ZOMBIE_SWEEP_INTERVAL_MS` | `30000` | Interval of the sweep that releases ownership of channels with no media. | SFU | |
| `CHANNEL_REAPER_ZOMBIE_TIMEOUT_MS` | `60000` | How long a claimed channel may have no media before it is released. | SFU | |
| `COORDINATION_PLACEMENT`, `COORDINATION_WAL`, `COORDINATION_RECORDINGS_S3` | `local`, `false`, `false` | No effect (see above). `COORDINATION_PLACEMENT` must still be one of `local`, `hash`, `least-loaded` or the process throws at load. | SFU | |
| `COORDINATOR_URL`, `SIGNALING_SERVER` | `http://localhost:4000`, `http://localhost:3000` | No effect (leftovers of the removed coordinator). | SFU | |

## Media (mediasoup, ICE, TURN)

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `MEDIASOUP_WORKERS` | CPU count | Number of mediasoup workers. Clustered pods put all rooms on worker 0 anyway. | SFU | ec2 (`2`) |
| `MEDIASOUP_ROOM_PLACEMENT` | `auto` | `spread` puts each room on the least-loaded worker; `primary` uses worker 0. `auto` = spread on a single node, primary when clustered; `spread` is refused when clustered. | SFU | |
| `MEDIASOUP_WORKER_MAX_PRODUCERS` | `200` | Soft per-worker producer cap used by room placement. | SFU | |
| `MEDIASOUP_WORKER_MAX_CONSUMERS` | `800` | Soft per-worker consumer cap used by room placement. | SFU | |
| `MEDIASOUP_ANNOUNCED_IP` | `127.0.0.1` | IP put in ICE candidates. Must be reachable by clients. | SFU | base (pod IP), ec2 (EIP via entrypoint), env.example |
| `MEDIASOUP_ANNOUNCED_IP_TCP` | `MEDIASOUP_ANNOUNCED_IP` | Separate IP for TCP candidates (local port-forward setups). | SFU | local |
| `MEDIASOUP_RTC_PORT` | `40000` | UDP base port; worker N uses base + N. | SFU | base, env.example |
| `MEDIASOUP_RTC_TCP_PORT` | `40001` | TCP base port; worker N uses base + N. | SFU | base, env.example |
| `MEDIASOUP_RTC_TCP_PORT_PER_POD` | on | Shift both bases by `ordinal * 10` per pod. `false` disables the shift (pods with their own IPs). | SFU | ec2 (`false`) |
| `MEDIASOUP_EXTERNAL_ANNOUNCED_IP` | none | Second candidate set announcing an external IP. Needs both external ports too. | SFU | ec2 (entrypoint export) |
| `MEDIASOUP_MIN_PORT`, `MEDIASOUP_MAX_PORT` | from `PORT` | Port range for transports without a fixed port (pipe and plain transports). Set both or neither. Default for `PORT` 3000-3055: `10000 + (PORT - 3000) * 1000`, 1000 ports; for any other `PORT`: 10000-10999, with a warning at boot. | SFU | |
| `MEDIASOUP_EXTERNAL_UDP_PORT` | none | UDP base for the external candidate set. | SFU | ec2 (`40030`) |
| `MEDIASOUP_EXTERNAL_TCP_PORT` | none | TCP base for the external candidate set. | SFU | ec2 (`40040`) |
| `ENABLE_UDP` | on | `false` disables UDP ICE. | SFU | base |
| `ENABLE_TCP` | on | `false` disables TCP listeners on the worker `WebRtcServer`. | SFU | |
| `LVS_ICE_TRANSPORTS` | derived | Force transport ICE protocols: `udp`, `tcp` or `both`. Unset: TCP-only when `NODE_ENV=development`, else UDP+TCP. | SFU | |
| `ICE_DISCONNECT_GRACE_MS` | `20000` | Close a transport this long after ICE disconnects. | SFU | |
| `ICE_CONSENT_TIMEOUT_S` | `25` | mediasoup ICE consent timeout. | SFU | |
| `LVS_KEYFRAME_REQUEST_DELAY_MS` | `1000` | Producer keyframe-request delay. | SFU | |
| `LVS_MIN_OUTGOING_BITRATE` | from config (2 Mbps) | Floor on consumer transport outgoing bitrate; `0` disables. | SFU | |
| `MAX_TRANSPORTS_PER_POD` | `1000` | Transport cap per pod. Cap syntax. | SFU | |
| `WORKER_RESPAWN_MAX_ATTEMPTS` | `6` | Respawn tries for a dead worker before liveness fails. | SFU | |
| `WORKER_RESPAWN_BACKOFF_MS` | `1000` | First respawn backoff. | SFU | |
| `WORKER_RESPAWN_BACKOFF_MAX_MS` | `15000` | Maximum respawn backoff. | SFU | |
| `WORKER_RESPAWN_DEADLINE_MS` | `60000` | A worker slot down longer than this fails liveness. | SFU | |
| `REAPER_TICK_INTERVAL_MS` | `5000` | Interval of the reaper that force-closes transports stuck in a bad state. | SFU | |
| `REAPER_STUCK_FOR_MS` | `60000` | How long a transport must be stuck before that reaper closes it. | SFU | |
| `WHEP_SUSTAINED_PLI_INTERVAL_MS` | `2000` | Interval of keyframe requests while a new WHEP consumer waits for video. | SFU | |
| `WHEP_SUSTAINED_PLI_MAX_MS` | `30000` | Stop those requests after this long. | SFU | |
| `MESH_LISTEN_IP` | `127.0.0.1` | Listen IP for mesh pipe transports. Must be `0.0.0.0` in a cluster. | SFU | base |
| `MESH_ANNOUNCED_IP` | `MEDIASOUP_ANNOUNCED_IP` (mesh); `127.0.0.1` (HLS, taps) | IP announced for mesh pipes; HLS and taps also use it for their local plain transports. | SFU | base (pod IP) |
| `MESH_PIPE_IDLE_SWEEP_INTERVAL_MS` | `60000` | Idle-pipe sweep interval. | SFU | |
| `MESH_PIPE_IDLE_TTL_MS` | `300000` | Close a pipe with no producers after this long. | SFU | |
| `LVS_BROWSER_URL` | `http://<HOST>:<PORT>` | This pod's browser-reachable base URL, gossiped and used in route and stage responses. | SFU | ec2, local |
| `LVS_BROWSER_ICE_TCP` | `<announced IP>:<TCP port>` | ICE TCP address advertised by `/api/route/:arn`. | SFU | local |
| `LVS_TURN_URL` | none | Browser-reachable TURN URL(s); enables TURN in `/api/ice-servers`. | SFU | ec2 |
| `LVS_TURN_STATIC_SECRET` | none | coturn shared secret for minting TURN credentials. | SFU | base (Secret `turn-shared-secret`) |
| `LVS_TURN_TTL_SECONDS` | `7200` | Lifetime of minted TURN credentials. | SFU | |
| `LVS_TURN_ANONYMOUS` | `false` | Give TURN credentials to callers without a token. Unsafe. | SFU | |
| `ICE_TRANSPORT_POLICY` | `all` | `relay` forces clients through TURN. | SFU | ec2 (`all`) |
| `TURN_PUBLIC_URL`, `TURN_PUBLIC_USER`, `TURN_PUBLIC_PASS` | none | Legacy static TURN entry, used only when `LVS_TURN_URL` is unset. | SFU | |
| `STUN_PUBLIC_URL` | none | STUN entry in `/api/ice-servers`. | SFU | |
| `DEBUG` | unset | Any value sets mediasoup worker log level to `debug`. | SFU | |

## Auth and tokens

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `ADMIN_TOKEN` | none | Admin bearer token (see top). | SFU | base (Secret `admin-token`), env.example |
| `OPS_TOKEN` | falls back to `ADMIN_TOKEN` | Ops bearer token (see top). | SFU, preStop hook | env.example (commented) |
| `LVS_SERVICE_TOKEN` | none | Service token for `/api/sessions` and chat SendEvent. | SFU | env.example |
| `INSECURE_DEV_MODE` | `false` | Local-development switch (see top). | SFU, live-captions | env.example |
| `NODE_ENV` | `production` in the image | `production` disables every insecure-dev shortcut and requires signed webhooks; `development` makes transports TCP-only. | SFU, live-captions | Dockerfile |
| `LVS_AUTH_BYPASS` | `false` | Opens `/api/sessions` (dev only, see top). | SFU | env.example |
| `JWT_KEY_DIR` | `/etc/jwt-keys` | Directory of RS256 PEM keys; ephemeral keys if empty. | SFU | base mounts the `jwt-keys` Secret there |
| `KEY_GRACE_PERIOD` | longest token lifetime (14 d + 5 min skew with the default caps) | Seconds a rotated-out key stays verifiable and in JWKS after `POST /api/admin/keys/rotate`. The default follows the token TTL caps below, so every token issued before a rotation keeps verifying until it expires. | SFU | |
| `JWT_KEYSET_MAC_SECRET` | none | MAC over the shared public-key set in Redis (see top). Required with `NODE_ENV=production`. | SFU | base (`sfu-secrets` key `keyset-mac-secret`) |
| `JWT_KEYSET_REFRESH_MS` | `5000` | How often each pod reloads the shared key set when its version moves. | SFU | |
| `JWT_KEYSET_PROPAGATION_MS` | refresh + 1000 | How long a pod waits after publishing a newly generated key before signing with it, so peers know it first. | SFU | |
| `JWT_SECRET` | none | HS256 secret, used only with `LVS_JWT_HS256_ALLOWED=true`. | SFU | |
| `LVS_JWT_HS256_ALLOWED` | `false` | Accept HS256 tokens. Unsafe. | SFU | |
| `LVS_LEGACY_QUERY_TOKEN_ENABLED` | `false` | Accept `?token=` on the chat socket and private playback. | SFU | |
| `WHEP_REQUIRE_AUTH` | `true` | WHEP needs a credential for the ARN. | SFU | |
| `LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS` | `1209600` (14 d) | Cap on stage-token TTL. | SFU | |
| `LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS` | `86400` | Cap on playback-token TTL. Also how long a viewer-session revocation is kept. | SFU | |
| `LVS_VIEWER_REVOCATION_SYNC_MS` | `5000` | How often each pod rebuilds its in-memory copy of viewer-session revocations from Redis (the cluster pubsub delivers them at once; this catches a missed event or a pod that started later). HLS requests check that copy. | SFU | |
| `LVS_PLAYBACK_COUNTRY_HEADER` | `CloudFront-Viewer-Country` | Header an edge sets with the viewer's ISO country code, read for a channel's `allowedCountries` only when the request came through a trusted proxy (`RATE_LIMIT_TRUSTED_HOPS` / `RATE_LIMIT_TRUSTED_PROXIES`). No GeoIP lookup is done. | SFU | |
| `LVS_PLAYBACK_COUNTRY_MISSING` | `deny` | When a channel restricts countries and the viewer's country is unknown (no trusted proxy, header absent or malformed): `deny` (fail closed) or `allow` (fail open). | SFU | |
| `LVS_CHAT_TOKEN_MAX_SESSION_MINUTES` | `180` | Cap on chat-token lifetime. | SFU | |
| `LVS_CORS_ORIGINS` | none (same-origin only) | Exact-match `Origin` allowlist, comma-separated. | SFU | ec2, env.example |
| `ALLOWED_ORIGINS` | none | CORS origins for HLS responses of private channels. | SFU | |
| `LVS_DM_TRANSCRIBE` | on only under `INSECURE_DEV_MODE` | Transcribe DM calls created through `/api/sessions`. | SFU | |
| `COGNITO_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` | `us-east-1`, none, none | No effect (middleware not mounted). | SFU | |

## Recording

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `RECORDING_ENABLED` | `true` | `false` skips building the recording subsystem. | SFU | |
| `RECORDING_DIR` | `/tmp/recordings` (SFU), `/recordings` (worker) | Local recording root; also where GC deletes local files and where the transcription worker reads `file://` legs. | SFU, transcription-worker | |
| `RECORDING_SEGMENT_SECONDS` | `30` | No effect: not read; single-file recordings write one fragmented MP4. | SFU | |
| `RECORDING_MIN_FREE_GB` | `1` | Refuse to start a recording below this free space. | SFU | |
| `RECORDING_FIRST_RTP_TIMEOUT_MS` | `8000` | Give up on a recording leg that receives no RTP in this time. | SFU | |
| `LVS_MAX_RECORDING_LEGS` | no cap | Per-pod cap on concurrent recordings. | SFU | |
| `LVS_COMPOSE_MAX_CONCURRENCY` | `2` | Concurrent compose jobs per pod. | SFU | |
| `LVS_COMPOSE_STEP_TIMEOUT_FACTOR` | `3` | Compose ffmpeg step timeout as a multiple of the media duration. | SFU | |
| `LVS_COMPOSE_STEP_TIMEOUT_MIN_MS` | `120000` | Floor of that timeout. | SFU | |
| `LVS_COMPOSE_STEP_TIMEOUT_MAX_MS` | `7200000` | Ceiling of that timeout. | SFU | |
| `LVS_COMPOSE_MAX_RETRYABLE_FAILURES` | `3` | Retryable compose failures before the record is marked failed. | SFU | |
| `LVS_COMPOSE_REAPER` | `on` | `off` disables re-driving stranded compose jobs. | SFU | |
| `LVS_COMPOSE_REAPER_INTERVAL_MS` | `300000` | Compose reaper interval. | SFU | |
| `LVS_COMPOSE_REAPER_BATCH` | `5` | Jobs re-driven per reaper pass. | SFU | |
| `LVS_RECORDING_LIST_MAX_ENTRIES` | `500` | Cap on `recordings:<arn>` list length. | SFU | |
| `RECORDING_RECONNECT_WINDOW_SECONDS` | `0` (off) | Keep a per-peer recording open this long after its last publisher leaves, so a participant who republishes stays in the same recording. 30 is a reasonable value. | SFU | |
| `RECORDING_PRESIGN_EXPIRES_SECONDS` | `300` (max 604800) | Lifetime of the presigned S3 URL the recording media routes redirect to when the file is in storage and not on the pod. | SFU | |
| `RECORDING_GC_ENABLED` | `true` | Run the recording GC singleton. | SFU | |
| `RECORDING_TTL_DAYS` | `30` | GC deletes recordings that ended longer ago than this. | SFU | |
| `RECORDING_GC_TICK_MS` | `21600000` (6 h) | GC interval. | SFU | |
| `RECORDING_CRASH_RECOVERY_ENABLED` | `false` | Recording session leases and the sweeper that marks orphaned recordings failed. | SFU | |
| `RECORDING_SWEEPER_TICK_MS` | `30000` | Sweeper interval. | SFU | |
| `RECORDING_DELETE_LOCAL_AFTER_UPLOAD` | `false` | Delete an S3 recording's local files once storage verifiably holds them (size matches, no upload, compose or mux-repair outstanding). See "Releasing local recording files" below before turning it on. | SFU | |
| `RECORDING_LOCAL_JANITOR_ENABLED` | `false` | Per-pod janitor that does the same for older recordings, plus ffmpeg scratch, after a grace period. Same caveats. | SFU | |
| `RECORDING_LOCAL_JANITOR_GRACE_MS` | `3600000` | Minimum age before the janitor deletes. | SFU | |
| `RECORDING_LOCAL_JANITOR_INTERVAL_MS` | `600000` | Janitor interval. | SFU | |
| `RECORDING_STAGE_DIR` | OS temp dir (`/tmp`) | Where compose, mux-repair and clips put copies of stored recording media they fetch because the local file is gone. Each process uses its own `lvs-stage-<pid>-…` subdirectory; directories of processes that are no longer running are removed at startup. Keep it outside `RECORDING_DIR`. In k8s base `/tmp` is the container's writable layer, not the recordings emptyDir: size ephemeral storage for it or point this at a volume. | SFU | |
| `RECORDING_STAGE_MAX_BYTES` | `8589934592` (8 GiB) | Most bytes those copies may hold at once, per process. A fetch that would exceed it fails (compose: retryable; clips: 429). | SFU | |
| `RECORDING_STAGE_TIMEOUT_MS` | `600000` | Time limit for fetching one object into the stage. | SFU | |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | none | S3 credentials for channels without their own, only on allowlisted buckets. | SFU | |
| `RECORDING_BUCKET_ALLOWLIST` | none | Comma-separated bucket names the pod's own credentials may be used on. Empty: every S3 channel must bring its own `accessKey` and `secretKey`. | SFU | |
| `AWS_REGION` | `us-east-1` | S3 region fallback. | SFU | |
| `S3_ENDPOINT` | none | S3 endpoint override (MinIO etc.). The only endpoint the pod's own credentials are used with; a channel `s3.endpoint` is honoured only with the channel's own keys. | SFU, transcription-worker | |
| `LVS_S3_UPLOAD_PART_SIZE_BYTES` | `8388608` | Multipart part size (minimum 5 MiB). | SFU | |
| `LVS_S3_UPLOAD_QUEUE_SIZE` | `4` | Multipart concurrency (1–32). | SFU | |
| `LVS_TRANSCRIPTION_MQ_URL` | none | Publish transcription jobs to the message-queue service. Unset: they go to a Redis list nothing reads. Do not set where platform-api also publishes (double transcription). | SFU | |
| `LVS_TRANSCRIPTION_MQ_ADMIN_TOKEN` | none | The message-queue service's `MQ_ADMIN_TOKEN`, sent only when the SFU creates the jobs queue. Needed once that service has auth on. | SFU | |
| `THUMBNAIL_DIR` | `/tmp/thumbnails` | Channel thumbnail directory. | SFU | |
| `FFMPEG_BIN` | `ffmpeg` | ffmpeg binary for thumbnails (live and recording interval thumbnails) and taps. | SFU | |
| `RECORDING_THUMBNAIL_MAX_CONCURRENT_ENCODES` | `2` | Recording interval thumbnails with a `resolution` below the source are scaled by a one-shot ffmpeg on the still image; at most this many run at once per pod (a capture over the cap skips its slot). Captures that need no scaling are not limited by it. Each recording has at most one capture in flight regardless. | SFU | |
| `CLIP_MAX_DURATION_SECONDS` | `60` | Longest clip `POST /:arn/clips` accepts. | SFU | |
| `CLIP_MAX_CONCURRENCY` | `2` | Clip ffmpeg jobs at once per pod (and one per channel). | SFU | |
| `CLIP_FFMPEG_TIMEOUT_MS` | `120000` | Timeout of each clip ffmpeg step. | SFU | |

### Releasing local recording files

Both release switches above are off by default and stay off until you turn them on. For an S3 destination the files under `RECORDING_DIR` are a staging copy; this is what reads them after the recording has finished, and what happens when they are gone:

| Reader | Without the local file |
|---|---|
| Recording media routes (`/recordings/:id/segments/:file`, `thumbnail.jpg`, transcript) | 302 to a presigned S3 URL; 503 while the upload is pending. |
| Compose after finalize, and the compose reaper | Fetches the missing legs from S3 into `RECORDING_STAGE_DIR`. Release also waits for a queued or running compose. |
| On-demand compose (`POST /recordings/:id/compose`) | The job can fetch the legs, but the route still refuses with 409 `SOURCE_LEGS_NOT_LOCAL` until its check is switched to `classifyComposeSources` (src/recording/composeSources.js). It also only runs on the pod that recorded the recording. |
| Mux-repair | Repairs a copy fetched from S3 for entries queued with the storage snapshot (everything queued from this version on). Release waits for a queued repair anyway. |
| Clips | Fetch the source from S3. |
| DVR (`/dvr/playlist.m3u8`, `/dvr/segments/:idx`) | Not safe yet. The routes still call `DvrPlaylist.synthesize` directly: a stored recording whose files are still on the pod is listed twice, so releasing them moves the segment indexes between playlist and segment fetch, and stored segments redirect to the record's `s3://` URL, which players cannot fetch. `src/api/channels/dvr.js` fixes both once the routes call it. |
| Admin orphan cleanup (`/api/admin/cleanup/recordings`, `/all`, `dry-run`) | Not safe. It treats a record of this pod whose local `recording_*.mp4` is gone as an orphan and deletes it from the recordings index. With release on, do not run it until it checks storage. |
| Upload retry | Needs the local file; release waits until no upload is outstanding. |

A `local` destination is never released: the file is the recording.

So with the current routes, turning on `RECORDING_DELETE_LOCAL_AFTER_UPLOAD` or `RECORDING_LOCAL_JANITOR_ENABLED` is safe for playback through the recording media routes, compose after finalize, the compose reaper, mux-repair and clips. It is not safe if anyone uses DVR, on-demand re-compose of a released recording, or the admin orphan cleanup. The janitor and release also skip any recording another reader is using at that moment (clips and mux-repair pin it).

## HLS

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `HLS_DIR` | `/tmp/hls` | HLS output directory (pod-local). Each session writes to its own `<channel>/s-*` directory. | SFU | |
| `HLS_RETENTION_MS` | `60000` | How long a stopped session's files stay on disk, so viewers can finish the last segments. | SFU | |
| `HLS_ABR_ENABLED` | `false` | Transcode an x264 ladder and write `master.m3u8`. | SFU | base (`false`) |
| `HLS_LADDER` | 1080p/720p/480p/audio | JSON override of the ABR ladder. | SFU | |
| `HLS_CODEC` | `h264` | `hevc` for HEVC output. | SFU | |
| `HLS_TIME_SEC` | `2` (`1` with `HLS_LOW_LATENCY`) | Segment duration in whole seconds; also sets the output keyframe interval and the stall alarm threshold. | SFU | |
| `HLS_LOW_LATENCY` | `false` | Advertise LL-HLS; no partial segments are actually produced. | SFU | |
| `HLS_PLI_INTERVAL_MS` | `2000` | Keyframe requests to the publisher while HLS runs. | SFU | |
| `HLS_SPAWN_FAILURE_MAX_COOLDOWN_MS` | `300000` | Maximum back-off after ffmpeg fails to start (missing binary, spawn error); the cooldown is 3 s doubled per consecutive failure, up to this. | SFU | |
| `LVS_HLS_VIEWER_WINDOW_MS` | `30000` | An HLS viewer counts while it has fetched a manifest within this window (viewer count). | SFU | |
| `LVS_HLS_VIEWER_MAX_PER_CHANNEL` | `100000` | Most distinct HLS viewers one pod tracks per channel for the count; past it, new viewers are not counted on that pod. | SFU | |
| `HLS_INBAND_METADATA_ENABLED` | `false` | Deliver timed metadata as in-band ID3 in the segments instead of `EXT-X-DATERANGE` in the playlists (single and ABR renditions). WebRTC viewers get the `timed.metadata` stage frame either way. | SFU | |

## Chat

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `CHAT_MAX_PAYLOAD_BYTES` | `8192` | Maximum inbound frame size. | SFU | |
| `CHAT_MAX_MESSAGE_LENGTH` | `500` | Maximum message length in code points. | SFU | |
| `CHAT_MAX_ATTRIBUTES` | `10` | Maximum message attributes. | SFU | |
| `CHAT_MAX_ATTRIBUTES_BYTES` | `1024` | Maximum attribute bytes. | SFU | |
| `CHAT_MAX_REASON_LENGTH` | `256` | Maximum delete/disconnect reason length. | SFU | |
| `CHAT_SEND_BURST` | `5` | Per-user send burst. | SFU | |
| `CHAT_SEND_REFILL_MS` | `1000` | Per-user token refill interval. | SFU | |
| `CHAT_MAX_CONNECTIONS_PER_USER` | `5` | Sockets per user per channel per pod. | SFU | |
| `CHAT_REVIEW_MAX_TIMEOUT_MS` | `3000` | Ceiling for a channel's message review handler `timeoutMs` (integer 50 to 10000; larger values are clamped to 10000). A channel that sets no `timeoutMs` gets 1000 ms, or this ceiling if it is lower. | SFU | |
| `CHAT_REVIEW_MAX_IN_FLIGHT` | `32` | Review handler calls in flight per channel per pod; a message beyond this gets the handler's fallback result without a call (1 to 10000). | SFU | |
| `CHAT_REVIEW_BREAKER_FAILURES` | `5` | Consecutive review handler failures (per channel and handler URL, per pod) that open the circuit breaker (1 to 1000). | SFU | |
| `CHAT_REVIEW_BREAKER_COOLDOWN_MS` | `30000` | How long an open breaker applies the fallback result without calling; then one trial call decides (100 to 3600000). | SFU | |
| `CHAT_MODERATION_LOG_MAX` | `1000` | Moderation log entries kept per channel, newest kept (1 to 10000; larger values are clamped). Invalid values fall back to the default. | SFU | |

## Webhooks, taps and events

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `LVS_WEBHOOK_SECRET` | none | Webhook HMAC secret (preferred name). | SFU | env.example (commented) |
| `WEBHOOK_HMAC_SECRET` | none | Legacy name for the same secret; `LVS_WEBHOOK_SECRET` wins if both differ. | SFU | |
| `WEBHOOK_FORMAT` | `native` | `eventbridge` sends EventBridge-shaped bodies. | SFU | |
| `LVS_WEBHOOK_ALLOWED_HOSTS` | none | Hostnames exempt from the private-address check (webhooks, S3 endpoints). | SFU | env.example |
| `EVENT_CATALOG_URL` | none | event-catalog to register emitted event types with at boot. | SFU | |
| `TAP_RESTORE_INTERVAL_MS` | `30000` | Re-arm and adopt persisted taps this often; the tap owner refreshes its claim on the same tick. | SFU | |
| `TAP_REATTACH_SETTLE_MS` | `1000` | After a publisher's producer reappears, wait this long before re-attaching its taps, so audio and video land together. | SFU | |
| `TAP_REATTACH_MAX_FAILURES` | `5` | Consecutive failed re-attaches (or ffmpeg crash loops) before a tap is marked `failed`. Back-off doubles from 1 s up to 60 s. | SFU | |
| `TAP_OWNER_STALE_MS` | 3 × `TAP_RESTORE_INTERVAL_MS` (90 s) | A tap whose owner pod has not refreshed it for this long is adopted by the channel's owner pod. | SFU | |
| `TAP_TMP_DIR` | `/tmp/taps` | Scratch directory for tap SDP files. | SFU | |
| `LIVE_CAPTIONS_SHARED_SECRET` | none | Sent as `X-Live-Captions-Secret` on PCM taps whose origin matches `LIVE_CAPTIONS_ORIGIN`; required by live-captions. | SFU, live-captions | |
| `LIVE_CAPTIONS_ORIGIN` | none | Origin of the live-captions service, for the header above. | SFU | |
| `STAGE_WS_PING_INTERVAL_MS` | `25000` | Stage socket ping interval. | SFU | |
| `STAGE_WS_REPLAY_BUFFER_SIZE` | `200` | Frames kept per channel for `lastEventId` replay. | SFU | |
| `STAGE_WS_REPLAY_BUFFER_TTL_MS` | `300000` | How long replay frames are kept. | SFU | |
| `LVS_ACTIVE_SPEAKER_ENABLED` | on | `false`/`0`/`off`/`no` switches off the stage `active-speaker.changed` and `audio.level` frames (no mediasoup observers are created). | SFU | |
| `LVS_ACTIVE_SPEAKER_INTERVAL_MS` | `300` (100–10000) | ActiveSpeakerObserver interval. | SFU | |
| `LVS_AUDIO_LEVEL_INTERVAL_MS` | `500` (350–10000) | AudioLevelObserver interval: at most one `audio.level` frame per room per interval. | SFU | |
| `LVS_AUDIO_LEVEL_THRESHOLD_DBOV` | `-60` (-127–0) | Producers quieter than this are left out of `audio.level`. | SFU | |
| `LVS_AUDIO_LEVEL_MAX_ENTRIES` | `10` (1–50) | Most participants listed in one `audio.level` frame. | SFU | |

## Rate limiting and quotas

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `RATE_LIMIT_PROFILE` | `production` | Limiter profile: `production`, `hangout-dev`, `legacy-ip`, `internal-test`. A channel can override it. | SFU | |
| `RATE_LIMIT_TRUSTED_HOPS` | none (trust no proxy) | How many `X-Forwarded-For` hops to trust when finding the client address. | SFU | |
| `RATE_LIMIT_TRUSTED_PROXIES` | none | Proxy addresses or CIDRs whose `X-Forwarded-For` is trusted. | SFU | |
| `RATE_LIMIT_REDIS_TIMEOUT_MS` | `250` | Redis timeout before the per-pod memory limiter is used. | SFU | |
| `MAX_CONCURRENT_STREAMS` | `50` | Per-account concurrent publish quota. Cap syntax. | SFU | |
| `MAX_VIEWERS_PER_CHANNEL` | `10000` | Per-channel viewer quota. Cap syntax. | SFU | |
| `LVS_VIEWER_COUNT_INTERVAL_MS` | `2000` | How often each pod publishes its per-channel viewer counts to Redis and pushes changed totals to its stage and chat sockets. A pod's entry is ignored after three intervals (at least 6 s) without a write. | SFU | |
| `MAX_INGEST_BITRATE` | `8500` | No effect (never enforced). | SFU | |
| `ACCOUNT_LIMITS_CACHE_MS` | `30000` | Cache time for per-account quota overrides. | SFU | |

## Observability and logging

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `LOG_LEVEL` | `info` (`INFO` in the worker) | Log level. | SFU, transcription-worker | |
| `LOG_PRETTY` | `false` | Human-readable logs via pino-pretty. | SFU | |
| `OTLP_ENABLED` | off | `1` starts OpenTelemetry tracing. | SFU | |
| `OTLP_ENDPOINT` | `http://tempo.observability.svc:4318/v1/traces` | OTLP/HTTP exporter URL. | SFU | |
| `OTLP_SERVICE_NAME` | `lvs-sfu` | Trace service name. | SFU | |
| `OTLP_SAMPLER` | `parentbased_traceidratio:0.01` | Sampler spec. | SFU | |
| `OTLP_HEAD_SAMPLE_HEADER` | `x-trace-sample` | Request header that forces sampling when `1`. | SFU | |
| `HOSTNAME` | set by the OS | Metrics node label when `NODE_ID` is unset. | SFU | |
| `CLOUDWATCH_NAMESPACE`, `CLOUDWATCH_REGION` | none, `us-east-1` | No effect (exporter not constructed). | SFU | |

## Lifecycle and misc

| Variable | Default | What it does | Read by | Set in |
|---|---|---|---|---|
| `DRAIN_TIMEOUT_MS` | `20000` | On SIGTERM, wait this long for client transports and recordings to reach zero. | SFU | |
| `SHUTDOWN_TEARDOWN_MS` | `25000` | Added to `DRAIN_TIMEOUT_MS` for the force-exit timer; alone, the force-exit after an uncaught exception. | SFU | |
| `LVS_STREAM_SESSIONS_MAX` | `100` (1–1000) | Stream sessions kept per channel (`GET /:arn/stream-sessions`); the oldest are deleted when a new one opens. | SFU | |
| `LVS_PARTICIPANTS_MAX` | `1000` (1–100000) | Participants kept per channel (`GET /:arn/participants`). A new participant evicts the oldest disconnected one; when every stored one is connected the new one is not stored and the list says `X-LVS-Participants-Truncated: true`. | SFU | |
| `LVS_PARTICIPANT_RETENTION_SECONDS` | `86400` (60–1209600) | How long a participant record lives after it was last written or seen; a connected participant's pod refreshes it every 15 s, so this is how long a disconnected participant stays listed. | SFU | |
| `LVS_PUBLISH_CONTROL_TTL_SECONDS` | `86400` (1–1209600) | Lifetime of a publish revoke or grant entry (`POST /:arn/participants/:id/revoke-publish`, `grant-publish`). A revoked participant can publish again once it expires; a `/api/sessions` participant keeps the role the revoke or grant recorded for the life of its session record. | SFU | |
| `WORKER_SIGNAL_EXIT_GRACE_MS` | `1000` | A mediasoup worker that exits on a signal sent to it waits this long before being respawned, so the process's own handler for the same signal can begin shutdown first. | SFU | |
| `IS_DASHBOARD` | `false` | `true` starts the legacy dashboard web server. | SFU | |
| `WEB_PORT` | `2020` | Port of that dashboard. | SFU | |
| `LVS_RTMP_HOST`, `LVS_RTMP_PORT` | none, `1935` | `POST /api/stages` advertises an RTMP URL; nothing listens on it. | SFU | |
| `RTMPS_ENABLED`, `RTMPS_PORT`, `RTMPS_CERT`, `RTMPS_KEY` | `false`, `443`, none, none | No effect (RTMP ingest not wired). | SFU | |
| `INGEST_ENDPOINT`, `PLAYBACK_BASE` | `http://localhost:2020` | No effect (overridden in `src/app.js`). | SFU | |
| `NODE_OPTIONS` | none | Node runtime flags; the manifests set the heap cap. | Node | base, ec2 |

## Python services

### live-captions (`services/live-captions/src/config.py`)

| Variable | Default | What it does |
|---|---|---|
| `LIVE_CAPTIONS_PORT` | `3915` | HTTP port for `POST /pcm`. |
| `LIVE_CAPTIONS_SHARED_SECRET` | none | Required `X-Live-Captions-Secret` value; refuses to start without it unless `INSECURE_DEV_MODE=true`. |
| `INSECURE_DEV_MODE` | `false` | Allows running without the secret (not with `NODE_ENV=production`). |
| `NODE_ENV` | none | `production` disables `INSECURE_DEV_MODE`. |
| `REDIS_URL` | `redis://localhost:16379` | Where captions are published (`captions:<arn>`). |
| `LIVE_WINDOW_SECONDS` | `3.0` | Maximum utterance window. |
| `LIVE_SILENCE_RMS` | `300` | RMS threshold for silence. |
| `LIVE_MIN_TRAILING_SILENCE` | `0.5` | Trailing silence that closes an utterance. |
| `LIVE_MIN_SPEECH` | `0.6` | Minimum speech length to transcribe. |
| `LIVE_ASR_MODEL` | `base` | faster-whisper model. |
| `LIVE_ASR_COMPUTE` | `int8` | faster-whisper compute type. |
| `LIVE_ASR_LANGUAGE` | `en` | Recognition language. |
| `LIVE_MAX_QUEUE_WINDOWS` | `8` | Queued windows before dropping. |

### transcription-worker (`services/transcription-worker/src/config.py`, `scripts/speech-cli.py`)

| Variable | Default | What it does |
|---|---|---|
| `MQ_URL` | `http://mq-message-queue:3000` | Message-queue service. |
| `MQ_ADMIN_TOKEN` | none | The message-queue service's operator token, sent only when the worker creates its queues. |
| `MQ_JOBS_QUEUE` | `transcription-job-queued` | Job queue. |
| `MQ_JOBS_DLQ` | `<jobs queue>-dlq` | Dead-letter queue. |
| `MQ_SUMMARIES_QUEUE` | `transcription-transcript-ready` | Output queue. |
| `MQ_WAIT_SECONDS` | `20` | Long-poll wait. |
| `MQ_VISIBILITY_TIMEOUT` | `600` | Message visibility timeout. |
| `MQ_HEARTBEAT_SECONDS` | `120` | Visibility heartbeat; must be shorter than the timeout. |
| `TRANSCRIPTION_MAX_ATTEMPTS` | `3` | Receives before a transient failure is dead-lettered. |
| `TRANSCRIPTION_RETRY_BASE_SECONDS` / `TRANSCRIPTION_RETRY_MAX_SECONDS` | `30` / `600` | Retry back-off. |
| `TRANSCRIPTION_MAX_LEGS` | `64` | Legs per job. |
| `TRANSCRIPTION_MAX_AUDIO_SECONDS` | `43200` | Audio length cap. |
| `TRANSCRIPTION_MAX_LEG_BYTES` | 4 GiB | Per-leg download cap. |
| `TRANSCRIPTION_FFMPEG_TIMEOUT_PER_MEDIA_SECOND` | `0.25` | ffmpeg timeout per second of media. |
| `TRANSCRIPTION_FFMPEG_TIMEOUT_MIN_SECONDS` | `60` | Floor of that timeout. |
| `TRANSCRIPTION_FFMPEG_TIMEOUT_MAX_SECONDS` | `3600` | Ceiling of that timeout (also read by `speech-cli.py`). |
| `RECORDING_DESTINATION` | `local` | Where legs and transcripts live: `local` or `s3`. |
| `RECORDING_DIR` | `/recordings` | Local root; `file://` URLs are confined to it. |
| `S3_BUCKET`, `S3_PREFIX`, `S3_REGION`, `S3_ENDPOINT` | none, none, `us-east-1`, none | Storage. `S3_PREFIX` must match the channel's `s3.prefix` for GC to find transcripts. |
| `S3_ALLOWED_BUCKETS` | `S3_BUCKET` | Buckets `s3://` URLs may name. |
| `LVS_BASE_URL` | `http://host.docker.internal:3901` | LVS base URL. |
| `LVS_TOKEN_ORIGINS` | origin of `LVS_BASE_URL` | Origins that receive the LVS admin token. |
| `LVS_ADMIN_TOKEN` | none | Token sent to those origins when fetching legs. |
| `TRANSCRIPTION_ENGINE` | `faster-whisper` | Or `opensuperwhisper` (macOS host). |
| `OPENSUPERWHISPER_BIN` | the macOS app binary | OpenSuperWhisper path. |
| `WHISPER_MODEL` | `distil-large-v3` (worker); required for `speech-cli.py` | Model. |
| `WHISPER_COMPUTE_TYPE` | `int8` | Compute type. |
| `WHISPER_BEAM_SIZE` | `5` | Beam size. |
| `WHISPER_LANGUAGE` | auto | Language. |
| `WHISPER_VAD_FILTER`, `WHISPER_SUPPRESS_LOW_CONFIDENCE` | `false` | `speech-cli.py` only. |
| `HF_HOME` | `/models` | Model cache. |
| `MAX_MESSAGES_BEFORE_EXIT` | `0` (never) | Exit after N messages. |
| `LOG_LEVEL` | `INFO` | Log level. |
| `TMPDIR` | system | `speech-cli.py` sets it to a private temp dir; not a setting. |
