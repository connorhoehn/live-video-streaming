# LVS backlog

Output of a full-repo audit on 2026-11-09 at commit `668d95d`. Five read-only
passes covered the media plane, cluster and deployment, recording and HLS,
the control-plane API and SDKs, and engineering health.

**How to read this.** Each item has an ID, a size (S under a day, M a few days,
L one to two weeks, XL a multi-week project) and a confidence mark:

- **[checked]** — the cited code was re-read after the audit and the claim holds.
- **[audit]** — reported by an audit pass with file evidence; not independently re-read.
- **[inferred]** — follows from the code but depends on runtime behaviour nobody exercised.

Nothing here was reproduced by running the system. Treat every [audit] and
[inferred] item as "confirm first, then fix".

## The short version

The real-time core is good: WHIP/WHEP signalling, simulcast, disconnect cleanup,
fenced channel ownership, and placement are careful work. Three things stand
between that core and the stated goal (an IVS clone that reaches
Instagram/TikTok-Live scale):

1. **One channel cannot outgrow one pod.** Every WebRTC viewer is redirected to
   the publisher's pod, clustered pods run all media on a single mediasoup
   worker, and HLS is served from pod-local disk. The ceiling is a few hundred
   viewers per channel and roughly 8k in the whole fleet.
2. **The deployment is not production-shaped.** Redis is one non-persistent pod
   that holds the channel catalog; graceful drain is documented but never
   called; health probes are a static 200; CPU limits are half a core.
3. **Recording loses data in the multi-pod S3 setup.** Nothing is uploaded
   until stop, a failed upload deletes the recording, and playback reads
   whichever pod's local disk the request lands on.

On top of that there are a handful of authorization holes that should be closed
before anything else, and CI is switched off.

---

## P0 — fix now (security holes, data loss, no safety net)

Small, independent, and each one is a live defect.

### Security

| ID | Item | Size | Evidence |
|---|---|---|---|
| SEC-1 | **Chat socket never checks the token's channel.** The upgrade verifies the JWT and chat capability, then subscribes to the ARN in the URL. A chat token for channel A reads, posts and moderates in any channel. Reject unless `payload.arn === parsed.arn`. | S | [checked] `src/chat/chatWsServer.js:87-124` |
| SEC-2 | **Path traversal through `recordingId`.** The segment and thumbnail routes validate `filename` but join `recordingId` into the path unvalidated; Express decodes `%2F` in params. Any credential for one channel can read another channel's recordings and transcripts. Validate against a strict pattern and assert the resolved path stays under the channel directory. | S | [checked] `src/api/channels/index.js:1541-1546`, `:1569-1583` |
| SEC-3 | **A guest publisher can rotate and receive the stream key.** `POST /:arn/keys/rotate` uses `publisherAuth`, which accepts any JWT with `role: publisher`, and returns the new key. A co-host becomes the owner. Restrict to stream key or admin. | S | [checked] `src/api/channels/index.js:2201`, `src/auth/channelAuth.js:48` |
| SEC-4 | **SendEvent accepts any channel-scoped token.** A view-only token can broadcast forged server events to every stage subscriber, with no rate limit. Require admin/service token or a dedicated capability. | S | [audit] `src/api/channels/chat-events.js:39-55` |
| SEC-5 | **Participant and chat tokens are indistinguishable.** No `aud`/`typ` claim, so a chat-only token can open consumer transports and read recordings on a private channel. Add `aud` (stage/chat) and `iss`, enforce per verifier, require a role on media routes. | M | [audit] `src/auth/participantTokens.js:62,108,161` |
| SEC-6 | **Kicks do not stick.** WHIP identity comes from `?participantId=` and the denylist checks that value, so a kicked publisher returns under a new id until the token expires. Derive identity from token claims; denylist by `sub`/`jti`; check it in bearer auth and both WebSockets. | M | [audit] `src/api/channels/index.js:375-404` |
| SEC-7 | **`X-Sfu-Proxied: 1` is trusted from any caller** and skips the ownership claim, so a client with a valid publish credential can publish on a non-owner pod with no fencing token. Strip at the ingress and sign inter-pod hops (the pickoff HMAC pattern already exists). | S | [checked] header trust at `src/api/channels/index.js:167-180`; impact [inferred] |
| SEC-8 | **Any publisher can tear down any other publisher's transport**, and WHIP DELETE tears down by participant rather than by transport. Require token identity to match the transport's participant unless stream key or admin. | S | [audit] `src/api/channels/index.js:1081-1108` |
| SEC-9 | **Token refresh takes the role from the request body**, ignoring the stored participant record. Use the stored role; make promotion an explicit endpoint. | S | [audit] `src/api/sessions/index.js:406` |
| SEC-10 | **Channel S3 credentials are stored and returned.** `s3.accessKey`/`secretKey` go into Redis and come back from `GET /:arn`, which strips only the stream key; viewers also see `webhookUrl`. Return a viewer projection; validate `s3.endpoint` like webhook URLs. | S | [audit] `src/storage/index.js:114-136`, `src/api/channels/index.js:2025-2032` |
| SEC-11 | **Transcription worker attaches the admin token to URLs from the queue** (any URL on the local backend; any URL containing "lvs" on S3), follows redirects, and reads arbitrary `file://` and `s3://` paths. Allowlist hosts and buckets; validate IDs. | S | [audit] `services/transcription-worker/src/storage.py:63-149` |
| SEC-12 | **Live-captions sidecar is unauthenticated on `0.0.0.0`.** Anyone who can reach the port can publish captions for any channel. Add a shared-secret header. | S | [audit] `services/live-captions/src/server.py:113-140` |
| SEC-13 | **Tap destinations are not checked for internal targets.** Reuse the webhook target validator. | S | [inferred] `src/api/channels/index.js:2211-2221` |
| SEC-14 | **Token TTLs are uncapped and untyped** — a stream-key holder can mint multi-year publisher tokens. Integer-check and clamp. | S | [audit] `src/api/channels/participantTokens.js:42` |

### Data loss and broken operations

| ID | Item | Size | Evidence |
|---|---|---|---|
| REC-1 | **A failed S3 upload in the single-file path deletes the recording.** The upload is queued for retry but `session.segments` stays empty, so the "zero tracks, zero segments" prune removes the directory; the retry then finds no file. Never prune while local media exists; persist an upload-pending record. | M | upload-failure path [checked] `src/recording/RecordingManager.js:1130-1160`; prune at `:1794-1815` [audit] |
| REC-2 | **Profile `none` still records**, and a channel with no profile resolves to `none` and records. The start gate only checks `cfg.enabled`, which defaults true. Gate start on the resolved profile. | S | [audit] `src/recording/RecordingManager.js:703,749-752` |
| REC-3 | **`PUT /recording-config` wipes the profile** by rebuilding the config from a fixed field list. Merge instead; reject `gcs`/`azure`, which no backend implements. | S | [audit] `src/api/channels/index.js:1953-1967` |
| BUG-1 | **Channel DELETE closes no transports.** It guards on `tm.closeRoomTransports`, which does not exist, so a deleted channel keeps publishing and viewers keep watching. It also removes the recording directory before checking the channel exists. | S | [checked] only reference is `src/api/channels/index.js:2103` |
| BUG-2 | **Tap DELETE always returns 404.** The route compares `t.id`; `listTaps` returns `tapId`. Taps and their ffmpeg processes live until pod shutdown. | S | [checked] `src/api/channels/index.js:2248`, `src/taps/TapManager.js:901` |
| BUG-3 | **`participantToRoom` is keyed by participantId alone**, so the same id in two channels (e.g. `host`) lets a leave in one remove the publisher from the other. Key by room and participant. Same root cause: admin disconnect and the denylist watcher ignore the channel. | S | [audit] `src/managers/RoomManager.js:126,137`, `src/api/admin/disconnect.js:51`, `src/workers/denyListWatcher.js:78` |
| BUG-4 | **Deleted chat messages reappear.** The delete frame reuses the message id, which the 60s cross-pod dedup drops, and history is never purged. Dedup on a per-publish nonce; remove from history. | S | [audit] `src/chat/ChatHub.js:131,159,226-236` |
| BUG-5 | **Bans do not disconnect the user**, and permanent bans probably 500 (`expiresAt: null` passed to `hSet`) — likely the cause of the known-red chatBans test. | S | [audit]/[inferred] `src/api/channels/chatBans.js:38-44` |

### Safety net

| ID | Item | Size | Evidence |
|---|---|---|---|
| CI-1 | **GitHub Actions is disabled at the repo level.** The workflow added in `5a2f081` has never run on main. Enable it and confirm `npm ci` can fetch the private pins. | S | [checked] `gh api …/actions/permissions` → `enabled: false` |
| CI-2 | **Known-red tests make the suite exit 1 every time.** Add an explicit quarantine list that runs and reports without failing, one retry for the two timing flakes, then fix or delete. | S | [audit] `test/run-unit-tests.js:428-431` |
| CI-3 | **37 test files on disk are never run** because the runner uses a hand-maintained allowlist — including the `INSECURE_DEV_MODE` gate tests and `recording/compose-on-demand`. Switch to a glob with an exclude list, or fail when an unregistered test exists. | S–M | [audit] `test/run-unit-tests.js:14` |

---

## P1 — production readiness

### Deployment and failure handling

| ID | Item | Size | Evidence |
|---|---|---|---|
| OPS-1 | **Wire graceful drain.** `lifecycle.gracefulShutdown()` has no caller; SIGTERM goes to `app.shutdown()`, which stops recordings immediately and drops every session. Call the lifecycle drain, add a session-drain phase (push a reconnect frame, wait for transports to reach zero or a timeout), and raise `terminationGracePeriodSeconds`. Also fixes the `OPS_TOKEN` preStop bug in `k8s/base/sfu.yaml:75-78`. | M | [checked] `src/cluster/lifecycle.js:67`, `src/server.js:15-43` |
| OPS-2 | **Make Redis survivable.** One replica, no volume, no resources, no auth, no PDB — and it holds the channel catalog, stream keys, sessions and quotas. One failed lease renewal fences every channel. Use managed or replicated Redis with AOF; auto-reclaim after a fence when local producers are still live. | M–L | manifest [checked] `k8s/base/redis.yaml`; fence behaviour [audit] |
| OPS-3 | **Real health probes.** `/api/health` returns a static ok; the deep probe in `src/api/health.js` is mounted nowhere. Liveness = workers alive; readiness = workers OK, cluster joined, not draining, Redis connected. | S | [checked] `src/handlers/api/index.js:401-404` |
| OPS-4 | **A pod that boots without Redis stays broken.** The lease store keeps the dead client; singletons are disabled with no retry; with OPS-3 unfixed, nothing restarts it. Keep one client with a reconnect strategy, or fail readiness. | S | [audit] `src/services/redis-mesh-state.js:50-121` |
| OPS-5 | **Resource limits contradict the workload.** 500m CPU / 512Mi for two mediasoup workers, Node and ffmpeg, with `--max-old-space-size=768` above the container limit. The resources patch the comments rely on is not in the EC2 kustomization. | S | [audit] `k8s/base/sfu.yaml:203-206`, `k8s/overlays/ec2/` |
| OPS-6 | **HPA is miscalibrated.** 70% of a 50m request means it scales above 35m average; `maxReplicas: 8` exceeds the provisioned EIPs, so higher ordinals crash-loop in init; prometheus-adapter is required but not shipped. | M | [audit] `k8s/base/sfu-hpa.yaml:53,96-101` |
| OPS-7 | **Confirm external media is not all TURN-relayed.** No `hostNetwork` or `hostPort` on the SFU, while the EIP is attached to the instance. If true, every external session relays through one 500m coturn pod. Check `sfu_ice_pair_selected` first. | S–M | [inferred] `k8s/base/sfu.yaml:184-189` |
| OPS-8 | **PodDisruptionBudgets, zone spread, scale-down gated on drain.** None exist; scale-down kills the highest ordinal with its live sessions. Depends on OPS-1. | S | [audit] |
| OPS-9 | **Coturn: multiple replicas and TURNS on 443.** Single replica, `no-tls`, `Recreate`. | M | [audit] `k8s/base/coturn.yaml:16-55` |
| OPS-10 | **Signing-key rotation is pod-local.** After `POST /api/admin/keys/rotate`, tokens from that pod fail everywhere else. Store the keyring in Redis or a shared Secret with a reload signal; refuse to start in production without keys. | M | [audit] `src/auth/keys.js:145-166` |
| OPS-11 | **Alerting that can be trusted.** `SingletonLeaderMissing` fires forever on ex-leaders and never when nobody leads; the WHIP success alert counts redirects as failures; there is no Alertmanager. Fix the rules, add Alertmanager and Redis/coturn/node exporters, ship the orphaned QoE dashboards from `k8s/grafana.yaml`. | S–M | [audit] `k8s/base/prometheus-rules.yaml:42-47,308-310` |
| OPS-12 | **Container and network hardening.** Runs as root with build tools in the runtime image, no `.dockerignore`, no NetworkPolicy, unauthenticated Redis, the ingress exposes `/api/admin` and `/api/debug`, Prometheus scrapes with the full admin token, Grafana is `admin/admin`. | M | [audit] `Dockerfile`, `k8s/overlays/ec2/ingress.yaml:46` |
| OPS-13 | **`coordination.lock` uses the backend the code calls split-brain-prone** unless `CLUSTER_PUBSUB=redis`, which no manifest sets. It guards recording start/stop. Back it with `FencedLeaseStore`. | S | [audit] `src/services/cluster-adapter.js:108-119` |

### API hardening

| ID | Item | Size | Evidence |
|---|---|---|---|
| API-1 | **Rate limiting is misapplied.** Buckets key on `req.ip` with no `trust proxy`, so behind the ingress all publishers share one bucket, while the warm key comes from an unverified `jwt.decode`. Key on verified identity; add limiters to token mint, chat events, bans and compose. | M | [audit] `src/middleware/rateLimitProfiles/keyStrategies.js:22-83` |
| API-2 | **Chat limits.** No `maxPayload` (100 MiB default), no message length or per-user rate. Add them — this is also where slow mode goes. | M | [audit] `src/chat/chatWsServer.js:73,152` |
| API-3 | **Event subscriptions live in one pod's memory** and vanish on restart. Persist in Redis and load on every pod. | M | [audit] `src/services/webhookDispatcher.js:181` |
| API-4 | **Webhook delivery.** Add a dead-letter list with replay, sign `timestamp.body` (the timestamp is currently unsigned), add a per-channel sequence number, refuse unsigned sends in production. | M | [audit] `src/services/webhookDispatcher.js:290-329` |
| API-5 | **StopStream, channel delete and admin disconnect only act on the local pod.** Route to the owner pod; StopStream should require the ops token. | M | [audit] `src/api/channels/stream-actions.js:226-272` |
| API-6 | **Ending a session skips teardown** — transports, recording and room state stay up. Share one teardown with `DELETE /:arn`. | S | [audit] `src/api/sessions/index.js:487-490` |
| API-7 | **Delete or fix the legacy `/transports` API.** It trusts caller-supplied identity, skips quota, rate limiting and the denylist, and creates participants that never leave. No in-repo client uses it. | S | [audit] `src/api/channels/transports.js:17-148` |
| API-8 | **Cross-pod proxy drops headers** (`If-Match`, `Idempotency-Key`, `traceparent`), so a proxied WHEP ICE restart is treated as trickle. | S | [audit] `src/api/proxy.js:59-64` |

### Recording durability

| ID | Item | Size | Evidence |
|---|---|---|---|
| REC-4 | **Upload during the recording, not at stop.** Media lives only in an `emptyDir` until finalize and no record exists before finalize, so a pod death or rolling deploy loses every in-flight recording. Write a `state=recording` record at start, upload closed segments as they close, parallelise `stopAll`. | L | [audit] `src/recording/RecordingManager.js:1397-1408,4906-4911` |
| REC-5 | **Fix crash-recovery leases.** The heartbeat refreshes keys by ARN while the lease is registered by recordingId, so leases expire 30s in; the per-peer path never registers; the sweeper recovers no media. Needs REC-4 to have something to adopt. | S + L | key mismatch [checked] `RecordingManager.js:391` vs `:1054` |
| REC-6 | **GC never deletes per-peer legs, composed files, thumbnails or transcripts from S3.** Delete by recording prefix. Channel DELETE has the same gap. | S | [audit] `src/workers/recording-gc.js:386-395` |
| REC-7 | **Local files are never removed after upload**, against a 3Gi `emptyDir`; GC runs only on the leader and hardcodes `/tmp/recordings`. Delete after verified upload; add a per-pod janitor and a mid-recording disk watchdog. | M | [audit] |
| REC-8 | **Serve recording playback from storage, not pod disk.** The segment routes read local files and are not owner-routed, so most requests 404 in a multi-replica deployment. Redirect to a presigned or CDN URL for S3 destinations. | M | [audit] `src/api/channels/index.js:1565-1620` |
| REC-9 | **One retry path for every upload.** Leg, composed and thumbnail failures are not retried; a failed leg is persisted with a `file://` URL and handed to transcription. | M | [audit] `RecordingManager.js:1643-1646,4363-4365` |
| REC-10 | **Mux-repair queue is cluster-global for pod-local files**, so another pod pops the entry, finds nothing and marks the recording truncated. Key per node; probe per-peer legs. | S | [audit] `src/recording/RecordingRepair.js:31-177` |
| REC-11 | **Recording index is a capped, non-atomically rewritten Redis list.** GC can drop a recording persisted mid-run; entries past 500 are never collected. Short term `LREM`; long term a durable index. | S / L | [audit] `src/workers/recording-gc.js:287-348` |
| REC-12 | **Enforce the rest of the profile:** `retentionDays`, `destination`, `maxLegs` are ignored; GC uses one global 30-day TTL. | M | [audit] |
| REC-13 | **Reconnect window.** A participant who republishes under the same id vanishes from the rest of the recording, and producer count hitting zero stops it on the next tick. | M | [audit] `RecordingManager.js:2981-3006,4843-4847` |
| REC-14 | **Compose reaper:** resumed jobs produce local-only output for S3 recordings, bypass the semaphore and lock, and no ffmpeg step has a timeout. | M | [audit] `RecordingManager.js:4237-4647` |
| REC-15 | **Transcription worker reliability.** No redrive policy, so a failing job reappears hourly forever; no visibility extension; no idempotency check; legs read fully into memory; no duration cap. | M | [audit] `services/transcription-worker/src/worker.py:207-300` |

### Media-plane correctness

| ID | Item | Size | Evidence |
|---|---|---|---|
| MED-1 | **Close the transport on every non-201 exit.** WHEP creates the transport before the producer lookup and leaks it for 90–120s on 425/409/500; viewers polling a not-yet-live channel can fill the per-pod cap and block the publisher. | S | [audit] `src/api/channels/whep.js:650,919-929,1417` |
| MED-2 | **Stream-key reconnect should take over.** participantId defaults to `whip-${Date.now()}`, so after an encoder drop new viewers get the dead session for up to ~45s. Derive a stable id for single-publisher channels; prefer the newest producer. | M | [audit] `src/api/channels/index.js:375` |
| MED-3 | **Codec negotiation on WHIP.** The answer takes the offer's first codec without intersecting router capabilities, and the router only has H264 Main and VP9 profile 2. Safari and OBS-WHIP offers most likely get a 406. Add Baseline/High, VP9 profile 0, AV1. | M | [audit]; impact [inferred] `src/whip/sdpUtils.js:98-105`, `src/app.js:194-211` |
| MED-4 | **Remove the 2 Mbps outgoing bitrate floor outside development.** It was added for a loopback artefact and stops viewers under 2 Mbps from ever downswitching. | S | [audit]; impact [inferred] `src/managers/TransportManager.js:270-272` |
| MED-5 | **Throttle keyframe requests.** No `keyFrameRequestDelay`; each viewer join triggers about nine requests, so a join storm forces near-continuous keyframes on everyone. | S | [audit] `src/api/channels/whep.js:766-1332` |
| MED-6 | **Piped producers are never closed** by room teardown or fencing (looked up through an index that only covers WebRTC transports), and there is no unpipe RPC. | S–M | [audit] `src/mesh/MeshPipeManager.js:1113-1181` |
| MED-7 | **Taps die on producer churn** (no close listener) and can multiply across pods. | M | [audit] `src/taps/TapManager.js` |
| MED-8 | **ffmpeg spawn has no `error` handler** — a missing binary takes down the SFU via `uncaughtException`, whose handler has no force-exit timer. Shutdown does not stop HLS muxers. | S | [audit] `src/hls/HlsMuxer.js:503`, `src/server.js:46-50` |
| MED-9 | **A failed worker restart is never retried**; if worker 0 fails to respawn the pod 500s indefinitely. Retry with backoff, then fail readiness. | S | [audit] `src/managers/WorkerPool.js:224-234` |
| MED-10 | **Encrypt and add RTX to inter-pod pipes.** Currently `enableSrtp: false`, no retransmission. | S | [audit] `src/mesh/MeshPipeManager.js:525,608` |
| MED-11 | **Channel reaper deletes ownerless channels older than 4h**, which would break pre-provisioned broadcast channels. Confirm against `sessionStore.isReapable`. | S | [inferred] `src/workers/channel-reaper.js:131-166` |

---

## P2 — scale architecture

These are the projects that move the ceiling. Suggested order: SCALE-1 and
SCALE-2 first (they unblock WebRTC audiences in the low thousands per channel),
then SCALE-3/4 (HLS for everything larger).

| ID | Item | Size | Evidence |
|---|---|---|---|
| SCALE-1 | **Let viewers land on any pod.** The pre-route middleware 307s every WHEP to the owner pod, so the mesh-pipe edge path never serves production traffic and one pod failure drops 100% of a channel's audience. Route WHEP to the least-loaded pod, pipe on demand at WHEP time, keep the owner as origin. Fan out on first viewer per pod instead of to every peer, and add `mesh.pipe.close`. | XL | [checked] `src/api/channels/index.js:940-948`; `whep.js:524-534` |
| SCALE-2 | **Use every core.** Clustered pods force `primary` placement — all media on worker 0 — because mesh pipes are bound to that router. Add intra-pod `pipeToRouter` so consumers spill to other workers, with a per-worker pipe router for mesh. | L | [checked] `src/managers/WorkerPool.js:702-707` |
| SCALE-3 | **HLS behind an origin and CDN.** Segments live on the owning pod's `/tmp/hls`; other pods answer 307 with no `Location`; every request does a channel-store read on the SFU. Push segments and playlists to S3 or an origin tier behind a CDN. Stopgap: add the HLS routes to `OWNED_PATTERNS`. Also fix segment names restarting at `seg_00000` under 10-minute public caching. | XL | [audit] `src/api/channels/hls.js:99-235` |
| SCALE-4 | **Egress worker fleet.** Every video publish starts an x264 HLS transcode, a thumbnail ffmpeg and an x264 encode per recorded participant inside the SFU pod — including stages nobody watches over HLS. Move transcode, compose and the ABR ladder to separate workers; start HLS on first playlist hit with an idle stop; stream-copy H.264 sources; enforce a leg cap. | XL | call site [checked] `src/api/channels/index.js:697-699` |
| SCALE-5 | **Real LL-HLS or none.** The muxer passes DASH options the HLS muxer ignores, so no `EXT-X-PART` is produced while the playlist advertises blocking reload; `_HLS_part` requests stall 5s. Use a real packager or remove the mode. | L | [audit] `src/hls/HlsMuxer.js:457-458` |
| SCALE-6 | **RTMP/RTMPS ingest.** The server classes exist but nothing requires them and the 1935 Service is in no kustomization, so OBS-style encoders have no RTMP path. Wire RTMP with H264 passthrough through the shared publish hooks; decide on SRT or delete it. | L / XL | [checked] no `require` of `RtmpIngestServer`/`SrtIngestServer` in `src/` |
| SCALE-7 | **Relay tier and multi-region.** No cascade SFUs, no region concept, no global router. Design after SCALE-1/2 land. | XL | [audit] |
| SCALE-8 | **Redis access patterns.** Lease scripts are single-primary only; one ZSET per channel for viewers (a hot key on a big stream); `KEYS` is still the code default in two readers; the peer-load map is uncached on every claim. Flip defaults, cache, count viewers per pod and sum (approximate at scale), hash-tag lease keys. | M | [audit] `src/services/ViewerTracker.js:13-32`, `src/cluster/peerLoad.js:352-371` |
| SCALE-9 | **Tenant model.** No `accountId` on channels or tokens; per-account quota overrides are unreachable; one shared admin token sees everything. Add accounts, scoped API keys, per-account list, metering and audit log. | XL | [audit] `src/middleware/quotaMiddleware.js:19-27` |
| SCALE-10 | **Viewer-experience SLIs.** Add a client QoE beacon (rebuffer, stall ratio, playback latency), a cluster viewer-concurrency series and SLO burn-rate alerts. Deploy an OTel collector and enable tracing — it is scaffold only today. | M | [audit] |

---

## P3 — IVS parity and interactivity

### IVS parity gaps

| ID | Item | Size |
|---|---|---|
| IVS-1 | **Stages and chat rooms as real resources.** `CreateStage` and `CreateRoom` mint ARNs that are never stored, so Get/Delete/CreateParticipantToken with them return nothing. Persist the mapping; add get/list/delete. | L |
| IVS-2 | **Pagination** (`maxResults`/`nextToken`) on channels, recordings, clips and bans; the bans list loops one Redis call per ban. | M |
| IVS-3 | **Channel update, tags, channel types** (latency mode, ingest bitrate caps, transcode presets). | M |
| IVS-4 | **Stream sessions and ingest health API** (ListStreamSessions, GetStreamSession, bitrate/fps). | M |
| IVS-5 | **Viewer sessions and revocation.** The `viewerSession` claim is minted and never read. Add playback restriction policies (geo/origin). | M |
| IVS-6 | **Timed metadata.** `TimedMetadataQueue` is never constructed, so the route always 503s. Wire it, deliver to WHEP viewers as well as HLS, and write it into recordings. | S + M |
| IVS-7 | **Clips.** `ClipManager` is never instantiated and would fail if it were (calls a `storage.upload` no backend implements). | M |
| IVS-8 | **Live server-side composition** with layouts (grid, PiP, featured). Today composition is a post-call grid only. Belongs on the egress fleet (SCALE-4). | XL |
| IVS-9 | **Recording features:** multi-rendition recording, HLS VOD output, interval thumbnails stored to S3, reusable recording configurations. | L |
| IVS-10 | **Chat:** message review handler (moderation hook), logging configuration, HTTP DeleteMessage, moderator role. | M |
| IVS-11 | **Participant resource:** ListParticipants/GetParticipant, token attributes, revoking publish without a full kick. | M |
| IVS-12 | **Real-time extras:** active-speaker and audio-level observers, data channels, SVC/temporal layers, WHIP PATCH for network changes. | M each |

### Interactivity beyond IVS

Most of this belongs in sibling repos; listed so the gaps are visible.

| ID | Item | Where |
|---|---|---|
| INT-1 | Reactions/hearts at high fan-in, with batched fan-out | realtime-modules + gateway (not verified there) |
| INT-2 | Slow mode, pinned comments | ChatHub here, with API-2 |
| INT-3 | Viewer count pushed to clients, approximate at scale | here, with SCALE-8 |
| INT-4 | Guest invite / co-host: publish revoke without kick | here (IVS-11); ring/invite is in the gateway |
| INT-5 | PK battles / multi-host across channels | here — needs cross-channel piping or IVS-8 |
| INT-6 | Polls, Q&A, gifts (ledger) | platform-api + gateway; timed metadata here syncs to HLS |
| INT-7 | Raise hand | gateway / realtime-modules |
| INT-8 | SDK surface for chat, HLS, viewer count, recordings; ship or remove the three no-op hooks in `packages/lvs-react/src/stubs.js` | `packages/` |

---

## P4 — hygiene

| ID | Item | Size |
|---|---|---|
| HYG-1 | **Admin UI cannot build and is not in any image.** `tsc` fails at `ui/src/routes/dashboard/IntegrationHealth.tsx:131`; the Dockerfile writes a placeholder page instead of copying the build. Fix and ship, or document as dev-only. | M |
| HYG-2 | **Admin UI barely uses the component library.** No `AppShell` or page templates; a hand-rolled shell and breadcrumbs; ~900 lines of hand-rolled WebRTC hooks; 10 inline styles. Move the shell to `AppShell`, routes to templates, and the hooks to realtime-modules. | L |
| HYG-3 | **CI breadth.** Add `kustomize build` per overlay, pytest for both Python services, `go build`, `ui` typecheck, `lvs-react` tests, image build and scan. Delete the dead integration job (`test/cluster-test.js` targets a removed coordinator). | M |
| HYG-4 | **Real linting.** "Lint" is `node --check`. Add ESLint with `no-undef`, `no-unused-vars` and a floating-promise rule, warn-only to start. | M |
| HYG-5 | **Boot path is untested** — `src/app.js` is only required by two known-red tests. Add one boot smoke test and a coverage baseline. | M |
| HYG-6 | **Node 20 is past end-of-life** in `engines`, CI and both Dockerfiles. Move to 22 or 24; add `.nvmrc`. | S–M |
| HYG-7 | **Dead code sweep:** RTMP/SRT if not wired, most of `RouterManager`, `ConfigManager`, the Cognito middleware, `tenantRateLimit.js`, `src/api/metrics.js`, `FfmpegReadySignal.js`, dead flags in `src/config/flags.js`, `COORDINATOR_URL` and coordinator scrape rules, the duplicate top-level `k8s/*.yaml`. | M |
| HYG-8 | **Scripts:** 30 of 67 are referenced nowhere, including four that flip a deleted flag. Delete the stale set and add an index. | M |
| HYG-9 | **Dependencies:** remove `mediasoup-client`, `eventemitter3`, `js-yaml`; move `socket.io-client` to dev; consolidate `jsonwebtoken` onto `jose`; add dependabot; commit `wcli/go.sum`. | S |
| HYG-10 | **Repo oddities:** nine tracked `.tmp/test-recordings-*` files, `package.json` `main` pointing at a missing file, `author: "Your Name"`, no LICENSE file, session-labelled test names (`wave5-contract.test.js`), duplicate-named tests. | S |
| HYG-11 | **Docs:** write `docs/ARCHITECTURE.md`, generate an OpenAPI spec, add SLO targets, generate an env-var reference (`.env.example` documents ~19 of 140+), fix four non-existent admin routes in `docs/adopting-lvs.md`, restore or strip the 30 references to a missing `.agent/` directory. | M–L |

---

## What not to redo

The audit found these solid; leave them alone.

- **Ownership and placement:** per-channel fenced leases with monotonic tokens over the gossip registry, single-flight claims, the hop-capped load-aware placement pipeline, admission control with 503 + Retry-After.
- **WHIP/WHEP signalling:** idempotency keys, fencing check before produce, m-line alignment, ICE restart with ETags, header-extension and payload-type remapping.
- **Cleanup:** observer-close chains, worker-death eviction, three layered reapers.
- **Mesh pipe mechanics:** handshake dedupe, fenced produce, late-join re-fan. The problem is routing and the missing close, not the plumbing.
- **Token crypto:** RS256 pinned, constant-time comparisons, dev bypasses gated on `INSECURE_DEV_MODE`.
- **Webhooks:** target validation with DNS pinning, atomic cross-pod retry claiming.
- **Recording internals:** fragmented MP4 output, the DirectTransport bridge and first-RTP gating, atomic compose writes, multipart upload with abort.
- **Secrets hygiene:** nothing sensitive is tracked; a committed-secrets test is wired in; `npm audit` is clean.
