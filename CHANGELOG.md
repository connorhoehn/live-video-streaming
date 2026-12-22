# Changelog

## Unreleased

- **The ec2 overlay no longer names one deployment's hosts.** Replace `SFU_HOST_REPLACE_ME` and `TURN_HOST_REPLACE_ME` before applying it; `scripts/apply-overlay.sh` refuses until you do. The `scripts/validate-*.sh` checks need `NLB_URL` set.
- Recording crash recovery (`RECORDING_CRASH_RECOVERY_ENABLED`, still off by default): a lapsed recording lease stays in Redis until the sweeper has adopted it, so a crash is recorded whenever the sweep runs, also on a single node restarted under the same `NODE_ID`. Only lapsed leases are adopted; before, a live recording on another pod could be.
- HLS: each session writes to its own directory, so a restarted stream no longer serves the previous playlist. A stopped session's files are deleted after `HLS_RETENTION_MS` (default 60 s), and leftovers of a crashed process at boot. `HLS_TIME_SEC` now sets the segment duration. The cluster event stream gets `hls.started` and `hls.stopped`.
- Viewer quota: viewers are expiring entries in `quota:viewer-slots:<arn>` renewed by the pod that serves them, so a crashed pod's viewers stop counting within 90 s. The old `quota:viewers:<arn>` counter is still read and expires by itself. The quota reset endpoint clears both, and now also works with node-redis v5's batched scan.
- A WHEP request whose transport closes during setup answers 503 instead of 201.
- `PORT` outside 3000-3055 gets RTC ports 10000-10999 (before: an out-of-range value); `MEDIASOUP_MIN_PORT` and `MEDIASOUP_MAX_PORT` override the range, `CLUSTER_PORT` the gossip port.

## 3.0.3 — 2026-12-08 — pod credentials only on allowlisted buckets and the server's own endpoint; Redis AUTH; keyset MAC required in production; chat user ids capped

**Breaking for existing deployments.** Set these before upgrading:

1. The `sfu-secrets` key `keyset-mac-secret` (32+ characters, `openssl rand -hex 32`) is required. With `NODE_ENV=production` the server does not start without `JWT_KEYSET_MAC_SECRET`, and the k8s manifests mark the key `optional: false`, so pods sit in a config error until it exists.
2. `RECORDING_BUCKET_ALLOWLIST` must list every bucket that channels without their own `accessKey` and `secretKey` record to. Unset means none: those channels stop uploading, and their recordings stop playing, until the bucket is listed.
3. Channels that do have their own keys but record to an unlisted bucket keep uploading, but lose stored playback (403), storage thumbnails and GC for their recordings. Those paths rebuild the backend from a recording snapshot that carries no keys, so they always use the server's credentials: the bucket must be listed. Adding keys to the channel does not restore them.
4. A channel without its own keys can no longer set `s3.endpoint` (other than one equal to the server's `S3_ENDPOINT`). Such configs get 403 `ENDPOINT_NOT_ALLOWED` at create and PUT and fail at run time. Move the endpoint to `S3_ENDPOINT`, or give the channel its own keys. The same snapshot rule applies: a keyed channel with its own endpoint loses stored playback, thumbnails and GC.
5. Turning the MAC on for the first time drops every key-set entry published without one. On clusters without the `jwt-keys` Secret (each pod signs with its own generated key), tokens signed by pods that ran before the upgrade stop verifying once those pods are gone or republish; clients must fetch new tokens. Roll all pods together.
6. `OPS_TOKEN`, when set, must pass the same strength check as `ADMIN_TOKEN` (not `ops` or `admin`, at least 24 characters, at least 6 distinct characters), and both now refuse a token of one repeated character. A weak one refuses boot outside `INSECURE_DEV_MODE`.

- **SEC-10.** The pod's own AWS credentials (the `AWS_*` env or the SDK's default chain) are used for a channel's S3 recording destination only when its bucket is in `RECORDING_BUCKET_ALLOWLIST` (comma-separated; unset or empty means none). A channel naming any other bucket must bring both its own `accessKey` and `secretKey`: channel create and `PUT /recording-config` answer 403 `{ code: 'BUCKET_NOT_ALLOWED' }` (checked against the merged config, so stored keys still count), and `createBackend` refuses the same configs at run time, which covers configs stored before this release (uploads, playback, thumbnails, GC and repair for them now fail until the bucket is allowlisted; adding keys restores uploads only, see item 3 above). One key without the other no longer mixes with the pod's; it counts as no keys. `POST /api/sessions` now applies the same create-time checks (destination, endpoint target, bucket and endpoint policy) as channel create; before, it stored the caller's `recordingConfiguration` unchecked. A non-string `s3.bucket` is refused rather than stringified.
- **SEC-10, endpoint.** The pod's credentials are only signed for the server's own endpoint (`S3_ENDPOINT`) or the AWS default. A channel `s3.endpoint` decides which bucket S3 reads a request as (`https://<bucket>.s3.<region>.amazonaws.com` or `https://s3.<region>.amazonaws.com/<bucket>`), so a listed bucket name with another bucket's endpoint would have signed for that other bucket. Without the channel's own key pair, create, `PUT /recording-config`, `POST /api/sessions` and `createBackend` refuse a channel endpoint with 403 `{ code: 'ENDPOINT_NOT_ALLOWED' }` (stored playback answers 403 too), and `S3Backend` ignores it. Path-style addressing follows the endpoint actually used; the region is still the channel's (the SDK only accepts a host label there, so it cannot move the request to another bucket).
- **OPS-10.** With `NODE_ENV=production` the server refuses to start without `JWT_KEYSET_MAC_SECRET` (or with fewer than 32 characters), and the keyring refuses an unauthenticated shared key set there too; elsewhere it warns. Entries without a valid MAC were already ignored when the secret is set. `k8s/base/sfu.yaml` and `k8s/partition-test.yaml` now require the `sfu-secrets` key `keyset-mac-secret` (`optional: false`).
- **OPS-10.** Redis AUTH and TLS from the environment: `REDIS_PASSWORD`, `REDIS_USERNAME` and `REDIS_TLS=true` fold into `REDIS_URL` (`src/config/redisUrl.js`), so node-redis and distributed-core see the same credentials. `k8s/base` reads the optional `sfu-secrets` key `redis-password` into both the SFU and Redis; absent, both run without auth as before. Redis gets the password through a config file on an in-memory volume, not on its command line, so it does not show in the container's process list.
- Chat user ids are 1..128 characters everywhere this server mints or accepts one: `signChat` throws `INVALID_CHAT_USER_ID`, the chat socket refuses a token whose `sub` is longer (403), and chat ban, unban and the admin chat disconnect answer 400 (ban also requires a string). The mint route already did.
- A shared key-set entry whose `mac` has the right length in characters but not in bytes (non-ASCII) is skipped; before, it made the key-set load throw, which stalled key refresh.
- The bearer scheme is read case-insensitively everywhere (`bearer`, `Bearer`, `BEARER`). Before, some routes (tap create and delete, channel-key auth, quotas, ICE servers) only took `Bearer`.
- Tests pin that a tap's `createdBy` comes from the credential (stream key `channel`, admin token `operator`), never from the request body.
- A WHIP tap's resource Location is logged as its origin only.
- Transcription: the SFU sends `LVS_TRANSCRIPTION_MQ_ADMIN_TOKEN` and the worker sends `MQ_ADMIN_TOKEN` as a bearer when creating message-queue queues (operator-only once that service has auth on); data calls carry no operator token.

## 3.0.2 — 2026-12-08 — operator taps need the admin token to delete; no weak admin token

- `DELETE /api/channels/:arn/taps/:id` now checks who made the tap. A tap records `createdBy`: `channel` when the channel's stream key created it, `operator` when the admin token did (also in Redis, so it survives a restore; a record without the field reads as `operator`). The admin token deletes any tap; the stream key deletes only a `channel` tap and gets 403 for an operator's (live captions, the meeting assistant's sink); a publisher JWT, which a guest publisher holds, is 403 as before. With `ADMIN_TOKEN` unset an operator tap's delete answers 500. platform-api live captions and the agent portal's meeting assistant already delete with the admin token; the admin dashboard now does too instead of a saved stream key.
- The admin dashboard no longer falls back to the bearer `admin` when no token is stored. It sends no bearer and shows an "Admin token needed" sign-in state; a stored token the server refuses (401) is cleared, which brings the sign-in state back.
- The server refuses to start when `ADMIN_TOKEN` is the literal `admin` or shorter than 24 characters (`src/config/adminToken.js`), unless `INSECURE_DEV_MODE=true` outside production, which logs a warning and goes on. An unset token is unchanged (admin routes answer 500). `k8s/partition-test.yaml` now reads `ADMIN_TOKEN` from an `admin-token` Secret instead of the literal `admin`.

## 3.0.1 — 2026-12-08 — tap listing is operator only

`GET /api/channels/:arn/taps` now needs the admin token. It used to admit any publisher-level credential for the channel (stream key, or a publisher JWT, which a guest publisher holds), and a tap destination can carry a secret in its path, such as a per-call sink token. Without a bearer it answers 401, with any other bearer 403, and with `ADMIN_TOKEN` unset 500. Creating and deleting taps are unchanged. Every known caller (platform-api live captions, the agent portal's meeting assistant, the admin dashboard) already sends the admin token.

## 3.0.0 — 2026-12-01 — the audit backlog sweep; event-catalog 0.10.9, distributed-core 0.52.0

Releases the audit backlog work of 9 to 11 November (`docs/BACKLOG.md`, item by item with commits in `docs/BACKLOG-PROGRESS.md`). Major because API-7 removes the legacy transports API and several routes now refuse what they used to accept.

- Security: chat tokens bound to their channel; stage and chat tokens typed and accepted only where they belong; WHIP identity taken from the token; signed inter-pod hops; signing keys shared across the fleet; capped token TTLs; recording paths guarded; tap destinations checked; live-captions ingest authenticated.
- API: rate limits on every sensitive route keyed on verified identity; legacy transports API removed (API-7); paginated lists and channel PATCH with tags; shared webhook subscriptions with dead letters and a timestamped signature; chat size, rate, connection limits and slow mode; chat moderation control plane; participants, publish revoke and grant, viewer-session revocation, playback restrictions.
- Media and recording: encoder reconnect takes over a broadcast; WHIP codec negotiation; timed metadata reaches HLS viewers; clips; server-side active speaker; recordings kept when an upload fails, played back from storage, per-recording retention; stream quota slots.
- Operations: SIGTERM drains sessions; real health probes; Redis reconnect; transcription worker dead-letters and heartbeats; Kubernetes manifest follow-ups; ESLint with defect-finding rules; boot smoke test.
- SDK and admin UI: lvs-client and lvs-react follow the server's identity and drain rules and gain a chat client; the admin UI is on the component library (vendored tarballs).
- Pins move: event-catalog 0.10.7 to 0.10.9 (2b7bcc30), distributed-core 0.51.2 to 0.52.0 (db7d7299).

## 2.0.4 — 2026-11-08 — event-catalog 0.10.7

event-catalog pin moves from 0.3.59 to 0.10.7 (a045aca3), whose client signs audience-bound service auth. No code change.

## 2.0.3 — 2026-11-07 — INSECURE_DEV_MODE

One flag opens local-development shortcuts: `INSECURE_DEV_MODE=true` with
`NODE_ENV` not `production` (`src/config/insecureDev.js`, copied from
service-runtime). Nothing else opens a security default.

- `LVS_AUTH_BYPASS=true` counts only with the flag (sessions gate, Cognito
  middleware). Set without it, or in production, the `/api` router refuses to
  start. The start-up path announces dev mode once.
- The admin token stands in for a stage token only under the flag.
- `LVS_DM_TRANSCRIBE` unset: DM transcription on only under the flag (was: on
  whenever not production). Set it to `true` to turn it on elsewhere.
- `LVS_CORS_ORIGINS` unset or `*`: no cross-origin browser access unless the
  flag is on; same-origin requests (the dashboard UI) still pass.
- `/api/metrics` needs the admin or ops token unless the flag is on. Prometheus
  scrapes must send a bearer token. `k8s/base/prometheus.yaml` now sends the
  `admin-token` Secret as `authorization: Bearer` (mounted read-only).
- `/api/channels/:arn/chat/events` honours `LVS_JWT_HS256_ALLOWED` like
  `bearerAuth`.
- The Cognito middleware answers 503 without `COGNITO_CLIENT_ID` instead of
  accepting any token from the pool.
- `/api/health` reports `insecureDevMode`.
- Local stacks that set `LVS_AUTH_BYPASS=true` must also set
  `INSECURE_DEV_MODE=true`.

## 2.0.2 — 2026-11-07

- Bump distributed-core to 0.51.2. No code changes needed.

## 2.0.1 — 2026-11-07

- Bump distributed-core to 0.51.1 (security releases 0.51.0/0.51.1).

## 2.0.0 — 2026-11-07 — security review round 2

Breaking: unauthenticated clients that relied on open routes, STANDARD call
channels, anonymous WHEP or `?token=` on HLS/WHEP stop working.

- **ec2 coturn peer CIDR is now explicit.** `k8s/overlays/ec2/coturn-peer.env` feeds `LVS_TURN_ALLOWED_PEER_IPS` (placeholder `VPC_CIDR_REPLACE_ME`); coturn refuses to start until it is set, and refuses entries overlapping 0/8, 127/8 or 169.254/16.
- **Every `/api/channels/:arn/*` route checks a credential for the arn**
  (`src/auth/channelAuth.js`). Reads (GET `/:arn`, `/producers`, `/viewers`,
  `/recording`, clips list/get, chat bans, `/stream`) take a participant JWT,
  the stream key, the admin token or a playback token; media reads (live
  `thumbnail.jpg`, DVR playlist/segments, clip download) also take a playback
  token in `?token=`. Writes (WHIP DELETE, clip create/delete, chat
  ban/unban, tap list, stream-key rotation — which returned the new key to
  anyone) need the stream key, a publisher JWT or the admin token.
  `DELETE /:arn` needs the ops or admin token. `GET /:arn/hls/debug` was
  removed (shadowed by `/hls/:segment`, so unreachable, and unauthenticated).
- **Call channels are PRIVATE.** `POST /api/sessions` defaults to `PRIVATE`
  (`type: 'STANDARD'` opts a broadcast in); private-channel WHEP/HLS accept
  any credential for the arn, so participants' stage tokens keep working.
- **Webhook targets are checked everywhere**: `PUT /:arn/webhook`, `POST
  /api/channels` `webhookUrl`, `POST /api/sessions` `metadata.webhookUrl`, and
  again by `WebhookDispatcher` at every delivery, which pins the socket to
  the validated address.
- **Transport binding**: WHEP PATCH/layers/DELETE and WHIP DELETE answer 404
  unless the transport belongs to `:arn`. `WHEP_REQUIRE_AUTH` defaults to
  true and accepts either participant role or a playback token.
- **Tokens**: `ADMIN_TOKEN` is not a stage token in production (still an
  operator credential on HTTP routes); admin/ops token checks are constant
  time (`src/auth/safeEqual.js`); `LVS_LEGACY_QUERY_TOKEN_ENABLED` defaults to
  false — see "Playback credentials" in `docs/adopting-lvs.md`.
- `test/loop-parser.test.js` no longer reads the deleted `.agent/` design doc;
  `npm test` has no standing failure.
- Tests: `test/api/channels/channel-routes-auth.test.js`,
  `test/api/sessions/session-channels-private.test.js`,
  `test/api/webhook-targets.test.js`,
  `test/api/channels/transport-channel-binding.test.js`,
  `test/auth/token-hardening.test.js`.

## 2026-11-07 — credentials out of the repo, fail-closed defaults (security fix package 4)

- **coturn**: `use-auth-secret` only, secret from the `turn-shared-secret`
  Kubernetes Secret (coturn refuses to start without it; create it with
  `hack/genturnsecret.sh`). The static TURN user is gone. `denied-peer-ip`
  covers 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24,
  192.168/16, 198.18/15, 240/4 and the IPv6 loopback, NAT64, ULA and
  link-local ranges; `LVS_TURN_ALLOWED_PEER_IPS` re-allows a pod CIDR where
  the relay must reach the cluster (the cloud-edge patch sets k3s's). The ec2
  overlay no longer replaces the entrypoint (it was starting coturn on the
  image's default config); it hands the public IP over via
  `EXTERNAL_IP_FILE`. The SFU reads the same Secret; the ec2 SFU patch sets
  `LVS_TURN_URL` (it set `TURN_URL`, which nothing reads).
- **Removed**: the committed DTLS private key (`k8s/base/dtls-cert.yaml`,
  plus the stale `k8s/dtls-cert.yaml` and `k8s/coturn.yaml` copies), the
  committed TURN secret (`k8s/cloud-edge/turn-secret.yaml`) and
  `proxy-ca.pem` from git (now gitignored). Treat the old DTLS key and TURN
  credentials as burned. `k8s/README.md` documents per-environment secrets
  and the DTLS cert command.
- **Dockerfile**: no proxy CA in the trust store. Behind an intercepting
  proxy, pass `--secret id=proxy_ca,src=proxy-ca.pem` (Tilt does when the
  file exists); `hack/with-proxy-ca.sh` uses it for the npm/pip steps only.
  `ENV NODE_ENV=production` stays in the runtime stage.
- **`LVS_JWT_HS256_ALLOWED` defaults to false.**
- **No `admin` default token**: npm dev scripts require `ADMIN_TOKEN`;
  `hack/doctor.sh`, the `scripts/validate-*` harnesses and `validate-chat.js`
  take `$ADMIN_TOKEN` or the cluster's `admin-token` Secret; the sfu preStop
  hook has no fallback.
- Test/CI gate: `test/security/committed-secrets.test.js` (plain and
  base64-encoded private keys, TURN defaults, proxy CA, admin defaults, HS256
  default, coturn config).

## 2026-11-07 — sessions, recordings and webhooks behind auth (security fix package 3)

- **`/api/sessions` takes only the service token.** Create, join,
  refresh-token, end and by-lobby accept `Bearer $LVS_SERVICE_TOKEN`
  (platform-api's `VIDEO_SERVICE_TOKEN`) and nothing else; a Cognito user
  token used to mint a publisher token for any session under a body-supplied
  `userId`, skipping platform-api's lobby checks. `LVS_AUTH_BYPASS` (never in
  production) still opens the participant routes for local stacks. A hard end
  (`hard: true`, or no `participantId`) always needs the service token. The
  reflective CORS on `/end` is gone.
- **Recording artifacts need a credential for the arn.** `GET
  /api/channels/:arn/recordings`, `/recordings/:id/segments/:file` (MP4s and
  `transcript.json`) and `/recordings/:id/thumbnail.jpg` accept the admin
  token, the stream key, a participant JWT or a playback token for the arn
  (`src/auth/recordingAuth.js`). Only a playback token may ride in `?token=`
  (for `<video src>`). No `Access-Control-Allow-Origin: *`; `Cache-Control:
  private, no-store`. The cross-channel SSE `/api/channels/recordings/events`
  is admin-only. The dashboard mints a playback token per channel
  (`ui/src/hooks/usePlaybackToken.ts`) and reads the SSE stream with fetch
  and its admin bearer.
- **`/api/event-subscriptions` is ops-only** and refuses targets that resolve
  to private, loopback, link-local, CGNAT or reserved addresses
  (`src/utils/webhookTarget.js`); internal receivers go in
  `LVS_WEBHOOK_ALLOWED_HOSTS`.
- Tests: `test/api/sessions/sessions-service-auth.test.js`,
  `test/api/channels/recordings-auth.test.js`,
  `test/api/event-subscriptions-auth.test.js`.

## 2026-11-07 — legacy signalling surface removed (security fix package 2)

- **Removed.** The socket.io room/webrtc/call signalling events
  (`src/websocket/events/{roomEvents,webrtcEvents,callEvents}.js`), the
  unauthenticated HTTP routes `POST /api/transports/{producer,consumer,connect,consume}`
  (`src/api/transports/*`), `GET|POST|DELETE /api/rooms*` (`src/api/rooms/*`)
  and `GET /api/streams`, `POST /api/streams/create` (`src/api/streams/*`),
  their tests, and the dead harnesses that drove them
  (`scripts/test-mesh-fanout.js`, `scripts/full-test.js`,
  `scripts/validate-fanout.sh` plus its Tilt and `validate-all.sh` entries).
  No caller in `packages/`, `ui/` or platform-api used them.
- **Kept, now admin-only.** The socket.io server carries only the dashboard's
  cluster event stream. The handshake needs `ADMIN_TOKEN` (`auth.token` or a
  Bearer header); no wildcard CORS. `ui/src/hooks/useClusterEvents.ts` sends
  the dashboard's stored admin bearer.
- **Channel transports need a scoped token.** `/api/channels/:arn/transports*`
  and its `/producers` now need the stream key, a participant JWT for that
  arn, or the admin token; connect/produce/consume refuse a transport from
  another channel and consume refuses a producer from another channel.
- `GET /api/peers`, `/api/stream-mappings`, `/api/clients` need the admin
  token; `/api/calls` needs the ops token.
- Tests: `test/websocket/dashboard-auth.test.js`,
  `test/api/legacy-surface-auth.test.js`.

## 2026-10-16 — channel reaper reads the fenced lease; spare Redis db for tests (lane V1 follow-up)

- **Pre-existing bug fixed.** `ChannelReaper` and the admin prune path
  (`src/api/admin/channels.js`) read `channel:owner:<arn>`, a key the lease
  stopped using long before V1, so every channel looked unowned and any
  channel older than the cutoff was reapable while a pod held it. Both now ask
  `ChannelRouter.readLeaseOwner(arn)` (new; reads through `FencedLeaseStore`,
  so there is one spelling of the key). It throws when ownership is
  unknowable (Redis error, no router, no lease store) and both callers keep the
  channel in that case. `src/app.js` already passed `channelRouter` to the
  reaper; the admin router gets it from the shared dependencies bag.
  Tests: `test/channel-reaper.test.js` and `test/api/admin/channels.test.js`
  now run a real `ChannelRouter` over `FencedLeaseStore` on the in-memory
  lease Redis and prove an owned channel is kept, an expired lease is reaped,
  a Redis failure keeps, and the reaper never touches the legacy key.
- **Tests no longer touch Redis db 0.** `test/helpers/test-redis.js` rewrites
  `REDIS_URL` to logical db `TEST_REDIS_DB` (default 13, 1-15 only). Used by
  `anti-stampede-multi-pod`, `cluster/leader-election-redis-regression` (now
  also deletes its lock key) and `redis-pubsub-duplicate`.
- **`anti-stampede-multi-pod` checks 3 and 6 fixed.** They still asserted the
  pre-hub#68 `placement-claim-window:<node>` INCR key; the claim window is a
  `RedisRateLimitStore` token-bucket hash at `lvs:rl:claim-window:<node>`.
  Check 3 now ages the bucket's `lastRefillAt` and expects a refill; check 6
  reads the hash (`tokens`, `lastRefillAt`) and its TTL.
- **`createRetry` test fixed.** It still expected `Redis not connected` to be
  transient; `712e5b1` deliberately made that fail fast. The test now asserts
  the fail-fast behavior.
- Not changed: `scripts/validate-channel-pinning.sh` and
  `scripts/validate-mode-flip-safety.sh` still `redis-cli GET channel:owner:`;
  they need a live cluster and were not run.

## 2026-10-16 — fenced channel ownership on distributed-core 0.49.0 (lane V1)

Upstream refinement goal, phase U5 (`agent-portal/docs/upstream-refinement-goal.md`).

- **distributed-core pin** moved from `b6f38f57` (v0.42.1) to
  `f0931a9b5c8fbd41d02c2a02d570c6d064a0da7c` (v0.49.0, contains v0.48.0).
  Breaking changes in between that touch this repo: the OpenTelemetry SDK
  packages, `lz4` and `zstd-codec` became optional peers (all already direct
  dependencies here; `@opentelemetry/resources` / `semantic-conventions`
  still arrive through `sdk-node`), and `redis` is a new optional peer
  (satisfied by our `redis@5`). Every symbol this repo imports from the root,
  `cluster/locks` and `messaging/peer` is unchanged.
- **`src/cluster/RedisLeaseStore.js` is deleted.** Its replacement,
  `src/cluster/FencedLeaseStore.js`, wraps the library's `FencedLease`
  (`distributed-core/cluster/leases`): `SET NX PX` plus `INCR <key>:fence` in
  one script, so every acquire of a key returns a strictly larger fencing
  token, and a lease that cannot prove ownership by its own deadline fences
  itself permanently.
- **Channel ownership (`ChannelRouter`)** claims through the fenced lease,
  single-flight per arn inside a pod. `claim()` answers `owned: true` only
  with a live lease and returns its `fencingToken`. When the lease fences,
  the pod drops the claim, releases the registry handle and the room-affinity
  lease, emits `ownershipLost`, and refuses every further write for that arn
  (`checkWrite`) until it holds a new lease.
- **Ownership-guarded writes carry and check the token.** WHIP refuses
  router/producer creation (503, retry) when the pod's lease fenced after the
  claim. `MeshPipeManager` refuses to fan out a fenced room, stamps
  `fenceToken` on every `mesh.pipe.produce`, and the receiving pod rejects a
  token below its per-room high-water mark or below the newest token in Redis
  ("stale fencing token"). The first produce under a newer token retires the
  room's piped producers minted under older tokens; the `resource:orphaned`
  teardown now closes only the dead owner's piped producers, so a new owner's
  pipes survive a late orphan event.
- **Singleton workers (`SingletonManager`)** elect through the same fenced
  lease; a leader whose renewals stop landing stops its worker by its own
  deadline.
- Tests: `test/channel-owner-failover-fenced.test.js` (four in-process nodes,
  the owner killed; ownership moves once, pipes rebuilt idempotently, no
  orphaned pipe or producer, the returning owner's stale token rejected) is in
  the unit runner. `test/helpers/fake-lease-redis.js` interprets the
  library's lease scripts in memory. `anti-stampede-multi-pod` tests 2 and 5
  now assert one winning pod and strictly increasing fencing tokens, and
  delete the `:fence` counters they create.
