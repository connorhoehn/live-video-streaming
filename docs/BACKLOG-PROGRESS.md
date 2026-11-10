# Backlog progress

Tracks work against `docs/BACKLOG.md`. Commits are local on `main` and not pushed.

## Done

| ID | Commit | What changed |
|---|---|---|
| SEC-2 | ff6ad5d | Recording media routes validate `recordingId` and keep resolved paths inside the channel directory. Bad ids now return 400. |
| SEC-3 | ff6ad5d | Stream-key rotation requires the stream key or admin token; publisher JWTs get 403. |
| BUG-1 | ff6ad5d | Channel DELETE checks existence first and closes the channel's transports (`TransportManager.closeRoomTransports`). |
| SEC-11 | b8ce141 | Transcription worker sends the LVS token only to allowlisted origins (`LVS_TOKEN_ORIGINS`), confines `file://` to `RECORDING_DIR`, restricts `s3://` to `S3_ALLOWED_BUCKETS`, validates job ids. The audit's redirect-leak sub-claim was false (httpx already strips the header). Non-allowlisted http(s) URLs are still fetched, without the token. |
| SEC-12 | b8ce141 | Live-captions requires `X-Live-Captions-Secret` on every POST and will not start without `LIVE_CAPTIONS_SHARED_SECRET` unless `INSECURE_DEV_MODE=true`. **Callers must send the header — see Needs Connor.** |
| SEC-1 | 2f03880 | Chat socket rejects the upgrade with 403 unless the token's `arn` matches the URL. |
| BUG-4 | 2f03880 | Cross-pod dedup keys on a per-publish nonce, and delete removes the message from Redis history. During a rolling deploy old pods still drop cross-pod deletes. |
| BUG-5 | 2f03880 | Permanent bans persist (no null hash field); banned users are closed with 4003 on every pod; the ban frame is no longer forwarded to clients. The chatBans test was already green, so it was not the cause of that known-red entry. |
| BUG-2 | ff6ad5d | Tap DELETE matches on `tapId`; restored taps keep their original id. |
| SEC-5 | 925a9c3 | New stage and chat tokens carry `aud` (`stage`/`chat`) and `iss`; older tokens are classified by their existing claims. Media and recording checks accept stage tokens only; the chat socket accepts chat tokens only. |
| SEC-4 | 0e500f5 | SendEvent accepts only the admin token, service token or the channel's stream key; participant and chat tokens get 403. No known caller found in this or the sibling repos. No rate limit added yet (API-1). |
| SEC-14 | 0e500f5 | Token TTLs must be positive integers and are clamped: participant 14 days, playback 1 day, chat 180 minutes (`LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS`, `LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS`, `LVS_CHAT_TOKEN_MAX_SESSION_MINUTES`). Bad values now return 400. |
| SEC-9 | 0e500f5 | Session token refresh mints with the role recorded at join. A different `role` in the body returns 409. Side effect: a publisher refreshing without `role` now keeps publisher (it used to be downgraded to subscriber). |
| REC-1 | ed6609a | A failed segment upload no longer deletes the recording. The record is persisted with `uploadStatus: pending`, the local file is kept, and a successful retry fills in `segments[]` and then sends `recording.completed`. If the retry gives up the record shows `uploadStatus: failed`, the local file stays, and no completed webhook is sent. |
| REC-5 | ed6609a | Lease bookkeeping only: the heartbeat refreshes leases by recording id and per-peer recordings register one. Recovering an orphaned recording's media is still open (needs REC-4). |
| SEC-8 | 91926cc | A participant token can only delete its own publisher transport (403 otherwise); teardown is scoped to the transport in the URL. Fully closed only once WHIP identity is bound to the token (SEC-6, in progress). |
| SEC-10 | 91926cc | S3 credentials are stripped from every channel response. Participant and playback tokens get a reduced view of the channel. `s3.endpoint` is validated like a webhook URL, so an in-cluster endpoint such as `http://minio:9000` needs `LVS_WEBHOOK_ALLOWED_HOSTS`. |
| SEC-13 | 91926cc | Tap destinations are checked against internal addresses. Follow-up in progress: admin-token callers are exempt so platform-api's captions tap to `localhost:3915` keeps working. |
| REC-3 | 91926cc | `PUT recording-config` merges onto the stored config; destinations other than `local`/`s3` return 400. |
| (follow-up) | 91926cc | DVR routes refuse ARNs resolving outside the recording root; channel DELETE now deletes the channel's taps (local pod only). |
| CI-3 | 3271922 | The runner discovers `*.test.js` under `test/` and `scripts/` and detects `node:test` files from their source. 45 files that were never run now run; six of them were stale and were updated. Full run at that point: 281 passed, 3 known-failing, 0 unexpected, of 284 files. |
| CI-2 | 3271922 | `KNOWN_FAILING` (runs, reported, does not fail the run) and `FLAKY` (one retry) lists with reasons. The six failures named in the backlog all pass now. Known-failing today are three stale tests: `api-cluster-singletons`, `cluster/RoomMembership-sweep`, `services/redis-mesh-state-indexes`. |
| API-2 | 0cb3b8f | Chat limits: 8 KiB frames, 500-character messages, bounded attributes, per-user rate (burst 5 then 1/s, cluster-wide via Redis), 5 sockets per user per channel per pod. Slow mode exists on `ChatHub` (`setSlowMode`/`clearSlowMode`) with moderators exempt. The Redis script was checked against a throwaway Redis. Still to do: HTTP route for slow mode, a violations metric, and deleting the slow-mode key on channel delete. |
| OPS-5 | 63bcc05 | EC2 overlay: 2 CPU request, no CPU limit, 3Gi memory (request = limit), referenced from the kustomization. Base: 250m / 512Mi request, 1536Mi limit, heap flag 512. Rendered with `kubectl kustomize` only. |
| OPS-8 | 63bcc05 | SFU PodDisruptionBudget (`maxUnavailable: 1`) and soft zone/host spread. No PDBs on the single-replica services, where one would block node drains. |
| OPS-11 | 63bcc05 | `SingletonLeaderMissing` now fires when no pod leads; Alertmanager added with a receiver that sends nothing (configure a real one); QoE and routing dashboards ship from base. The WHIP success alert is only exact once the metric stops folding routing outcomes into `fail` (follow-up in `src/`). Redis/coturn/node exporters not added. |
| HYG-7 (k8s) | 63bcc05 | Deleted five unreferenced duplicate manifests, the coordinator scrape target, and `COORDINATOR_URL`, `MESH_HOST`, `MEDIASOUP_DTLS_*`. `k8s/sfu-rtmp.yaml` left in place pending the RTMP decision. |
| REC-6 | c776d43 | GC deletes a recording's legs, composed output, thumbnail and transcript by prefix (guarded so the prefix must end at the recording id). Assumes the transcription worker's `S3_PREFIX` matches the channel's `s3.prefix`. |
| REC-11 | c776d43 | Short-term fix only: GC removes each expired index entry with `LREM`, so recordings persisted mid-sweep survive. The capped Redis list is unchanged. |
| REC-10 | c776d43 | Repair queue is per node (`recording-repair:<nodeId>`); a file missing on this pod drops the entry without marking the recording truncated. Per-peer legs are still never probed (needs `src/app.js` repair-function changes). |
| REC-7 | c776d43 | Local files can be released once storage verifiably holds them, plus a per-pod janitor. **Both are off by default** (`RECORDING_DELETE_LOCAL_AFTER_UPLOAD=true`, `RECORDING_LOCAL_JANITOR_ENABLED=true` to enable) because the media routes still serve from pod disk; enable after REC-8. GC now honours `RECORDING_DIR`. No mid-recording disk watchdog. |
| SEC-6 | 5d050af | A participant token can only publish under its own identity (403 otherwise), and the denylist is checked against every identity the token carries on WHIP and WHEP. A kick closes that person's transports in that channel only, viewers and screen share included. Still open: tokens have no `jti`, so a kicked user's token still works on other routes until it expires, and a kicked viewer can watch a public channel anonymously. |
| SEC-13 (follow-up) | 5d050af | Admin-token tap creation may target internal addresses again, so platform-api's captions tap to `localhost:3915` works. |
| SEC-12 (follow-up) | 5d050af | LVS sends `X-Live-Captions-Secret` on PCM taps when `LIVE_CAPTIONS_SHARED_SECRET` and `LIVE_CAPTIONS_ORIGIN` are set and the tap's origin matches. |
| (found tonight) | 5d050af | WHIP stream quota was decremented twice and against the wrong account; it is now released once against the account charged. |
| API-3 | d0cad60 | Event subscriptions live in Redis; other pods pick up a change within about 5 seconds. Without Redis they stay in one pod's memory, as before. |
| API-4 | d0cad60 | Dead-letter list (1000 entries) with `GET /api/admin/webhooks/dead-letters` and `POST .../:id/replay`; new `X-LVS-Signature-V2: t=,v1=` header signing timestamp + body (old header unchanged); per-channel `sequence` field and `X-LVS-Sequence` header; unsigned sends refused when `NODE_ENV=production`. The admin route file is committed; its two-line mount lands with the pod-lifecycle batch. |
| HYG-8 | a33bbde | Three dead scripts deleted (`init-pipe-links.js`, `validate-studio.sh`, `validate-dashboard.sh`); `scripts/README.md` indexes the rest. The four flag-flip validators were kept because Tiltfile buttons and other scripts still call them. |
| HYG-9 | a33bbde | `eventemitter3` and `js-yaml` removed, `socket.io-client` moved to devDependencies; lockfile changed 14 lines. `mediasoup-client` kept: `src/core/WebServer.js:30` serves files from it. `jsonwebtoken`→`jose`, dependabot and `wcli/go.sum` not done. |
| HYG-10 | a33bbde | `package.json` `main`/`author` fixed, MIT `LICENSE` added, `.dockerignore` added, nine `.tmp` recordings untracked, `signaling` block removed from `config.json`, five test files renamed to functional names. |
| OPS-1 | 408a53b | SIGTERM now drains: draining flag, `server.going-away` frame on stage sockets, ownership release, wait up to `DRAIN_TIMEOUT_MS` (20s) for sessions and recordings, teardown under `SHUTDOWN_TEARDOWN_MS` (25s), force-exit at 45s. Checked by booting the server locally on spare ports, probing it, and sending SIGTERM (clean exit in 2s with no sessions). Not exercised with live sessions or in a cluster. |
| OPS-3 | 408a53b | `/api/health/live` (workers only) and `/api/health/ready` (workers, cluster joined, not draining, Redis). `/api/health` keeps its shape with liveness semantics. k8s probes updated; grace period 60s. |
| OPS-4 | 408a53b | One Redis client for the process lifetime with unbounded reconnect; readiness reflects Redis. Trade-off: while Redis is down, commands queue instead of failing fast. `singletons.js` still skips startup when Redis is down at boot (follow-up). |
| MED-9 | 408a53b | Dead mediasoup workers are respawned with backoff (6 attempts / 60s); liveness fails when exhausted. |
| MED-8 (part) | 408a53b | `uncaughtException` teardown has a force-exit timer; shutdown stops HLS muxers and closes all workers. The ffmpeg-spawn `error` listener in `HlsMuxer.js` is still open. |

## Skipped

| ID | Why |
|---|---|

## Needs Connor

| ID | Decision required |
|---|---|
| CI-1 | GitHub Actions is disabled in the repo settings. Not changed overnight because it is an account-level setting; enable it under Settings → Actions once the runner changes (CI-2, CI-3) are in. |
| OPS-5 | **Before applying the EC2 overlay:** SFU nodes must now be at least 4 vCPU / 8 GiB (c5.xlarge class) or pods stay Pending. The HPA can reach 8 replicas but the EIP ConfigMap example has 3 entries and the default EIP quota is 5 (OPS-6). |
| API-4 | Receivers (gateway, platform-api) should move to verifying `X-LVS-Signature-V2`; the old body-only `X-LVS-Signature` can be removed once they have. In production, webhooks now stop entirely if `LVS_WEBHOOK_SECRET` is unset — confirm it is set in the EC2 Secret. |
| HYG-8 | Stale but still wired: Tiltfile buttons at `Tiltfile:217-232` call four validators for a deleted flag and an overlay (`k8s/overlays/dcore/`) that no longer exists. `validate-tap.sh`, `validate-eventbridge.sh` and `load-test.sh` POST to `/api/test/ingest`, which was removed. Delete or rewrite — your call. |
| REC-2 | **Should a channel with no recording profile record?** Not fixed. An explicit `recordingProfile: 'none'` and "no profile set" are stored identically, because `channelStore.js:98` writes the resolved default (`none`) back onto the config. Gating on `none` would stop every channel created without a profile from recording; today those channels do record. Decide: (a) `none` means off for everyone, or (b) stop persisting the filled-in default so explicit `none` can be told apart. The sessions API always sets `dm` or `hangout`, so this mainly affects channels created directly. |
| SEC-10 | **Pod AWS credentials on owner-chosen buckets.** `S3Backend` falls back to the pod's `AWS_*` credentials when a channel has no keys of its own, so a channel owner can aim the pod's credentials at any bucket name. Needs a bucket allowlist or per-tenant credentials — a product decision. |
| SEC-9 | Check platform-api `videoSessions.ts:1020,1055`: it forwards the browser's `role` on refresh. That is now refused with 409 when it differs from the joined role. If viewer-to-publisher promotion should exist, it needs an explicit promote endpoint (IVS-11 / INT-4). |
| SEC-12 | **Action in platform-api (sibling repo, not edited):** `src/routes/voiceCapture.ts:139-150` and its `/dictate/*` calls must send `X-Live-Captions-Secret`. Until then run the live-captions sidecar with `INSECURE_DEV_MODE=true` or dictation gets 401. The LVS tap sender (`src/taps/TapManager.js:504,664`) is being updated in this repo as a follow-up. |
