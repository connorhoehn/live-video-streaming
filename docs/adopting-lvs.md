# Adopting LVS — operator playbook

This guide is for operators replacing AWS-IVS with `live-video-streaming` (LVS).
It covers what a production deployment needs, how the API maps to IVS,
and the knobs that govern capacity, auth, and recording.

LVS is positioned as the drop-in IVS replacement for `videonowandlater`. The
IVS-shaped HTTP surface (channels, WHIP/WHEP, HLS, recording, RTMP) is
parity-complete. distributed-core is the only coordination mode — all
singleton workers, cross-pod fan-out, and Raft-backed ownership are always
active. The one strategic note for a new adopter:

- **Multi-tenant quota** is plumbed but defaults to a single
  `'default'` account until you populate `channel.accountId` or JWT
  `accountId` claims. See [Multi-tenant adoption](#multi-tenant-adoption).

---

## Prerequisites

| Component | Version | Why |
|---|---|---|
| Kubernetes | 1.27+ | StatefulSet, headless service, downward API |
| Redis | 7+ | Channel store, rate-limit token bucket, pub/sub fanout in legacy mode |
| ffmpeg | 6+ | HLS muxing, recording, ID3 segment injection |
| Node.js | 20 LTS | Runtime |

Production deployments need:
- ≥3 SFU replicas (Raft quorum minimum)
- TCP port 4101 reachable pod-to-pod via `*.sfu` DNS (StatefulSet headless service)

---

## Deployment overlays

The repo ships two Kustomize overlays under `k8s/overlays/`:

| Overlay | Purpose | Apply with |
|---|---|---|
| `local` | Tilt-equivalent dev cluster, single SFU replica | `kubectl apply -k k8s/overlays/local/` |
| `ec2` | AWS EC2 single-host deployment | `kubectl apply -k k8s/overlays/ec2/` |

For a production 3-pod cluster, start from `k8s/base/` and patch in:
- `SEED_NODES=sfu-0.sfu:4101,sfu-1.sfu:4101,sfu-2.sfu:4101` — gossip seeds
- Domain / TLS / scaling specifics

---

## Required environment variables

Variables marked **required** must be set per pod or the SFU won't function
correctly. Defaults shown are dev-friendly; production deployments should
override.

### Identity & networking

| Variable | Default | Required | Notes |
|---|---|---|---|
| `NODE_ID` | `sfu1` | recommended | Stable per-pod identity; in k8s set from `metadata.name` via downward API |
| `PORT` | `3001` | — | HTTP API port |
| `POD_IP` | — | required in k8s | Pod-routable IP for gossip and mesh fan-out; set via downward API |
| `HOST` | `localhost` | — | Fallback announce address when `POD_IP` unset |
| `MEDIASOUP_ANNOUNCED_IP` | `127.0.0.1` | **required** | Public-facing IP that ICE candidates point to. Wrong here = no media. |
| `MEDIASOUP_RTC_PORT` | dynamic | — | UDP/TCP port range for WebRTC media |

### Cluster & storage

| Variable | Default | Required | Notes |
|---|---|---|---|
| `REDIS_URL` | `redis://localhost:6377` | **required** | Channel store, rate-limit token bucket |
| `SEED_NODES` | from `config.json` | required in multi-pod | `host:port` list for cluster gossip seeding; set empty for single-node dev |
| `CLUSTER_LISTEN_ADDRESS` | `0.0.0.0` | — | Gossip TCP bind address |
| `CLUSTER_ANNOUNCE_ADDRESS` | `POD_IP` / `HOST` | — | Address peers should dial back on |

### Auth

| Variable | Default | Required | Notes |
|---|---|---|---|
| `ADMIN_TOKEN` | — | **required for admin API** | Bearer token for `/api/admin/*` endpoints |
| `JWT_KEY_DIR` | `./keys` | required for RS256 | Directory containing JWKS private/public keys (`private.pem`, `private-rotation.pem`, JWKS-served public keys) |
| `JWT_SECRET` | — | only with `LVS_JWT_HS256_ALLOWED=true` | Shared secret for the legacy HS256 path |
| `WHEP_REQUIRE_AUTH` | `true` | — | WHEP needs a credential for the arn (participant JWT of any role, stream key, admin or playback token). Set `false` only for an anonymous public stage |
| `LVS_LEGACY_QUERY_TOKEN_ENABLED` | `false` | — | Accept `?token=` on HLS/WHEP playback and chat WS. Off: send `Authorization: Bearer` (see "Playback credentials"). Recording media GETs take a playback token in `?token=` regardless |
| `LVS_SERVICE_TOKEN` | — | **required for `/api/sessions`** | The only credential `/api/sessions` (create, join, refresh-token, end, by-lobby) accepts; set to platform-api's `VIDEO_SERVICE_TOKEN`. User tokens are refused because LVS cannot apply platform-api's lobby rules. A hard end always needs it |
| `LVS_AUTH_BYPASS` | `false` | — | Dev only; counts only with `INSECURE_DEV_MODE=true` (set without it, or in production, the process refuses to start): opens `/api/sessions` without the service token (never a hard end) |
| `INSECURE_DEV_MODE` | unset | — | Local development only (ignored when `NODE_ENV=production`, which the image sets). The only thing that opens a security default: `LVS_AUTH_BYPASS`, admin token as stage token, `LVS_CORS_ORIGINS=*`, unauthenticated `/api/metrics`, DM transcription default. Reported on `/api/health` |
| `LVS_JWT_HS256_ALLOWED` | `false` | — | Accept HS256 participant tokens signed with `JWT_SECRET`. Off by default: that path checks no audience or issuer |
| `LVS_WEBHOOK_ALLOWED_HOSTS` | — | needed for internal receivers | Comma-separated exact hostnames that `/api/event-subscriptions` may target even though they resolve to private or loopback addresses (e.g. `social-platform-api`). Everything else must resolve to public addresses; link-local (169.254/16) is always refused |

### Recording & HLS

| Variable | Default | Required | Notes |
|---|---|---|---|
| `RECORDING_ENABLED` | `false` | — | Master toggle; per-channel config also required |
| `RECORDING_DIR` | `./recordings` | — | Local filesystem destination when `destination: 'local'` |
| `RECORDING_TTL_DAYS` | `7` | — | Sweep cutoff for the `recording-gc` worker |
| `RECORDING_GC_TICK_MS` | `300000` | — | GC sweep interval (5 min) |
| `RECORDING_SEGMENT_SECONDS` | `30` | — | No effect: not read. Single-file recordings are one fragmented MP4, not segments. (HLS segment length is not set by this variable either.) |
| `RECORDING_MIN_FREE_GB` | `5` | — | Reject new recordings when disk below this threshold |
| `RECORDING_GC_ENABLED` | `true` | — | Kill-switch for the leader-elected GC worker; set to `false` to disable |
| `S3_ENDPOINT` | — | required for S3 destination | S3-compatible endpoint URL |
| `AWS_REGION` / `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | — | required for S3 destination | Standard AWS credentials |
| `HLS_DIR` | `/tmp/hls` | — | Where the HLS muxer writes segments |
| `HLS_ABR_ENABLED` | `false` | — | Enable adaptive bitrate ladder (3 renditions) |
| `HLS_LADDER` | `360p,720p,1080p` | — | Comma-separated rendition list |
| `HLS_LOW_LATENCY` | `false` | — | Enable LL-HLS (fragmented MP4 `.m4s` segments) |
| `HLS_INBAND_METADATA_ENABLED` | `false` | — | Mux ID3 onto MPEG-TS private PID for `TEXT_METADATA_CUE` events |
| `HLS_CODEC` | `h264` | — | Codec hint for ffmpeg |

### Capacity & limits

Cap variables share one parsing rule (`src/config/caps.js`): **unset or
empty keeps the default; `0` (or `unlimited` / `none` / `off`) means no
cap; a positive integer is the cap.** Before 2026-10 an explicit `0` was
read as `parseInt(v) || default` and silently became the default (so
`MAX_CONCURRENT_STREAMS=0` meant 50).

| Variable | Default | Required | Notes |
|---|---|---|---|
| `MAX_TRANSPORTS_PER_POD` | `1000` | recommended | Host-level transport ceiling, summed over all mediasoup workers. Triggers 503 + `Retry-After` when reached. |
| `MAX_CONCURRENT_STREAMS` | `50` | — | Per-account WHIP publisher cap (enforced only when Redis is connected) |
| `MAX_VIEWERS_PER_CHANNEL` | `10000` | — | Per-channel WHEP/HLS viewer cap |
| `MAX_INGEST_BITRATE` | `8500` | — | kbps; stored on the quota defaults, not enforced today |
| `ADMISSION_GATE_CAPACITY` | `100` | — | In-flight WHIP/WHEP signaling negotiations; over capacity is refused at once (503 + `Retry-After` 1–3 s, or a 307 pickoff), never queued |
| `MEDIASOUP_WORKERS` | CPU count | — | mediasoup workers per pod. Worker N binds UDP `MEDIASOUP_RTC_PORT+N` and TCP `MEDIASOUP_RTC_TCP_PORT+N`; open both ranges. |
| `MEDIASOUP_ROOM_PLACEMENT` | `auto` | — | `auto`: `spread` on a single-node pod (no seed nodes), `primary` when clustered. `spread`: each new room (channel) goes to the least-loaded worker (fewest rooms, then fewest weighted transports) and all its transports stay there. `primary`: every room on worker 0 (pre-2026-10 behaviour). `spread` is refused on a clustered pod because the cross-pod mesh pipes are bound to worker 0's router. |
| `MEDIASOUP_WORKER_MAX_PRODUCERS` / `MEDIASOUP_WORKER_MAX_CONSUMERS` | `200` / `800` | — | Soft per-worker transport caps: placement prefers a worker under them but never refuses a room for them. |
| `DRAIN_TIMEOUT_MS` | `30000` | — | Grace period after `SIGTERM` before exit; WHEP returns 503 + `Retry-After: 5` immediately |
| `ICE_DISCONNECT_GRACE_MS` | `5000` | — | How long to keep transports alive after ICE goes `disconnected` |

### RTMP / SRT ingest (optional)

| Variable | Default | Required | Notes |
|---|---|---|---|
| `RTMPS_ENABLED` | `false` | — | Enable RTMPS ingest listener |
| `RTMPS_PORT` | `1936` | — | RTMPS port |
| `RTMPS_CERT` / `RTMPS_KEY` | — | required if RTMPS_ENABLED | PEM file paths |

---

## Channel ARN scheme

LVS uses an AWS-IVS-shaped ARN: `arn:local:ivs:channel/<uuid>` (the
`local` partition is a sentinel to make it clear these are not real AWS
resources). Pass the ARN URL-encoded in every channel-scoped endpoint:

```
POST /api/channels                                  # create
GET  /api/channels                                  # list (paginated, below)
GET  /api/channels/:arn                             # get
PATCH /api/channels/:arn                            # update name, type, authorized, tags, webhookUrl, thumbnailConfig
DELETE /api/channels/:arn                           # delete
POST /api/channels/:arn/whip                        # publish (SDP body)
POST /api/channels/:arn/whep                        # subscribe (SDP body)
PATCH  /api/channels/:arn/whep/:transportId         # trickle ICE / ICE restart (draft-ietf-wish-whep-03 §4.4)
DELETE /api/channels/:arn/whep/:transportId         # tear down WHEP session (§4.2)
GET  /api/channels/:arn/hls/playlist.m3u8           # HLS pull
GET  /api/channels/:arn/recordings                  # list recordings (paginated, below)
POST /api/channels/:arn/timed-metadata              # inject metadata
POST /api/channels/:arn/clips                       # cut a clip from a recording
GET  /api/channels/:arn/stream                      # GetStream: LIVE/OFFLINE, streamId, ingest health
POST /api/channels/:arn/stream/stop                 # StopStream (ops token)
GET  /api/channels/:arn/stream-sessions             # ListStreamSessions (paginated, below)
GET  /api/channels/:arn/stream-sessions/:streamId   # GetStreamSession
GET  /api/channels/:arn/participants                # ListParticipants (paginated, below)
GET  /api/channels/:arn/participants/:participantId # GetParticipant
POST /api/channels/:arn/participants/:participantId/revoke-publish  # stop publishing, stay in the stage
POST /api/channels/:arn/participants/:participantId/grant-publish   # allow publishing again / promote
WS   /api/channels/:arn/chat/socket                 # IVS Chat wire-protocol (see Chat below)
WS   /api/channels/:arn/ws                          # Stage SDK discovery
```

On a multi-pod cluster, calls that act on a channel's live state — WHIP,
WHEP, recordings, taps, timed metadata, GetStream, StopStream and `DELETE
/api/channels/:arn` — are answered by the pod that owns the channel. A pod
that does not own it replies `307` with `Location:
/api/proxy/<owner>/<same path>`; re-send the same method and body there
(`fetch` and most HTTP clients do this by themselves for a 307; `curl`
needs `-L`). `POST /api/sessions/:id/end` and `DELETE
/api/admin/channels/:arn/participants/:participantId` are relayed to the
owner server-side, so the caller sees one response.

### Updating a channel and tags

`PATCH /api/channels/:arn` with any of `{ name, type, authorized, tags,
webhookUrl, thumbnailConfig, playbackRestrictionPolicy }` updates those fields
in one write (`playbackRestrictionPolicy`: see *Playback restrictions* under
Auth setup; `null` removes it). Each field
follows the same rule as its single-field route (`PUT /:arn/type`,
`/authorized`, `/webhook`, `/thumbnail-config`); a body with any invalid
field changes nothing. `recordingConfiguration` is not accepted here (its
`PUT /:arn/recording-config` starts and stops recordings), and neither is any
other field: both are `400`. Credential: the channel's stream key, the admin
token or the ops token. Each changed field sends a `channel.updated` webhook.

`tags` is a string-to-string map with IVS's limits: at most 50 entries, keys
1–128 characters and not starting with `aws:`, values up to 256 characters.
It can be set at `POST /api/channels` and with `PATCH`, where it replaces the
whole map (`{}` clears it). Tags are returned to the channel's owner (stream
key, admin token, `GET /api/channels`), not to participant or playback
tokens, which get the reduced viewer view of the channel.

Not implemented: IVS channel types for latency mode, ingest bitrate caps and
transcode presets. Those fields would have no effect, so they are refused.

### Pagination

`GET /api/channels`, `GET /:arn/recordings`, `GET /:arn/clips`,
`GET /:arn/chat/bans`, `GET /:arn/stream-sessions` and `GET /:arn/participants` take IVS-style `maxResults` (1–100, default 50) and
`nextToken` query parameters:

- **With either parameter** the answer is `{ "<channels|recordings|clips|bans|streamSessions|participants>": [...], "nextToken": "..." }`;
  `nextToken` is present only when there are more items. Pass it back
  unchanged; it is opaque and only valid for the list that issued it. A page
  may hold fewer than `maxResults` items while a `nextToken` is present.
- **With neither** the answer is the bare array these endpoints always
  returned, so existing callers keep working, but it is capped at 1000 items.
  When the cap cuts it short the response carries `X-LVS-Truncated: true`
  and `X-LVS-Next-Token: <token>`; pass that as `nextToken` to continue.

Order and what a walk sees while the list changes:

| List | Order | Guarantee |
|---|---|---|
| channels | fixed internal order (bucket, ARN) | Each channel that exists for the whole walk appears exactly once; one created mid-walk may or may not appear; a deleted one disappears. |
| recordings | oldest finished first (the index order) | Each recording present for the whole walk appears once, and recordings finished during the walk are included at the end. If the recording a token points at is removed by retention or the 500-entry index cap, the walk resumes at the next later recording. |
| clips | newest first | Each clip present for the whole walk appears once; clips created during the walk are not part of it. |
| bans | by user id | Each ban present for the whole walk appears once; a ban added mid-walk appears only if its user id sorts after the last one returned; lifted or expired bans disappear. |
| stream sessions | newest first (start time) | Each session present for the whole walk appears once; a session started during the walk is not part of it; one trimmed by the history cap disappears. |
| participants | oldest first join first | Filters apply before paging, so a participant whose state changes mid-walk can be skipped or appear on the next page under the other filter; one that joins mid-walk appears at the end; one evicted by the cap or expired disappears. |

### Participants and publish control

The IVS `ListParticipants` / `GetParticipant` resource for a channel (stage),
plus revoking publishing without a kick and granting it back — the explicit
promote path for someone who joined as a subscriber (co-host / guest invite).

**What a participant is.** One holder of a participant token, keyed by the
token's `participantId` claim (its memberId when it has none), or one
stream-key or admin publisher, keyed by the id it publishes under (without
`:screen`). It is `CONNECTED` while it holds, on any pod, a subscribed stage
socket, a WHIP publish or a WHEP viewer transport made with its token, and
`DISCONNECTED` after the last one closes or its pod dies (within three 15 s
heartbeats). A disconnected participant stays listed for
`LVS_PARTICIPANT_RETENTION_SECONDS` (24 h) after it was last seen; at most
`LVS_PARTICIPANTS_MAX` (1000) are kept per channel, the oldest disconnected
one making room for a new one. When every stored participant is connected a
new one is not stored and the list carries `X-LVS-Participants-Truncated:
true`. Deleting the channel deletes them. Any pod answers: each pod writes its
own connections to Redis.

```json
{
  "participantId": "nia-m3x0", "channelArn": "arn:…", "userId": "nia", "memberId": "6c1e…",
  "displayName": "Nia", "attributes": { "seat": "guest" },
  "state": "CONNECTED", "published": true,
  "publishing": [{ "producerId": "…", "kind": "video", "source": "camera", "muted": false }],
  "role": "publisher", "capabilities": ["PUBLISH", "SUBSCRIBE"],
  "firstJoinTime": "…", "disconnectTime": null,
  "publishRevoked": false, "publishPermission": null, "credential": "participantToken",
  "identities": ["6c1e…", "nia-m3x0", "nia"], "connections": { "stageSocket": 1, "whip": 1, "whep": 1 },
  "sdkVersion": "lvs-client/0.6.0", "browserName": "Chrome", "browserVersion": "131.0.0.0",
  "osName": "macOS", "osVersion": "10.15.7", "userAgent": "Mozilla/5.0 …"
}
```

`published` means the participant published at some point; `publishing` is
what it publishes now (`source` is `camera` or `screen`, `muted` follows
`PATCH /:arn/producers/:id/state`). `role` is the token's role.
`capabilities` drops `PUBLISH` while publishing is revoked and adds it after a
grant. Browser and OS come from the User-Agent of the join request; the SDK
version from an `X-LVS-SDK-Version` header or, for the stage socket, an
`sdkVersion` query parameter. The fields after `disconnectTime` are the
owner-level view.

**Routes.**

- `GET /api/channels/:arn/participants` — filters `filterByState`
  (`CONNECTED`/`DISCONNECTED`, alias `state`), `filterByUserId` (alias
  `userId`), `filterByPublished` (`true`/`false`); paginated as above
  (`participants`).
- `GET /api/channels/:arn/participants/:participantId` — 404 when unknown.
- `POST …/participants/:participantId/revoke-publish` with optional
  `{ "reason": "…" }` (at most 256 characters). Closes the participant's
  publisher transports (camera and screen) on every pod; its WHEP viewers and
  stage socket stay up, so it stays in the stage as a subscriber. A later WHIP
  with any token naming the participant — its participantId, memberId or user
  id, so a re-minted token for the same user too — gets `403 { "error":
  "publishing revoked", "reason": "publish_revoked" }`, on every pod and after
  pod restarts, until it is granted back or the entry expires
  (`LVS_PUBLISH_CONTROL_TTL_SECONDS`, 24 h).
- `POST …/participants/:participantId/grant-publish` — reverses a
  revocation. For a `/api/sessions` participant it is also the promotion:
  revoke and grant set the role recorded at join, so `POST
  /api/sessions/:id/refresh-token` then mints a publisher token (and after a
  revoke a subscriber token; asking for the other role is still a 409). A
  participant whose token came from `POST /:arn/participant-tokens` gets a
  publisher token from the channel owner the usual way.

Both answer `200 { participantId, channelArn, changed, publishRevoked,
publishPermission: { state, reason, by, at }, participant }` (`participant`
is null for a session participant that never connected). The participant
must have connected or be registered by `/api/sessions/:id/join` (404
otherwise). When the permission changed they emit the stage frame and webhook
`participant.publish-revoked` / `participant.publish-granted` with
`{ participantId, userId?, reason? }`.

**Auth.** The admin token, the service token or the channel's stream key for
all four routes. A participant token of the channel may read the list and
one participant and gets the reduced view (no `publishRevoked`,
`publishPermission`, `credential`, `identities`, `connections` or client
fields); it may not revoke or grant (403). Playback and chat tokens get 403.
Without Redis the routes answer 503.

**Token attributes.** `POST /:arn/participant-tokens` and `POST
/api/sessions/:id/join` take `attributes`, a map of string values: at most
1 KB in total (UTF-8 bytes of every key plus every value, the IVS limit),
keys of 1–128 bytes without control characters, at most 64 entries; anything
else is a 400. They are carried in the token, returned in the mint response
(`participantToken.attributes`, and `attributes` from join), re-minted by
session token refresh, shown on the participant, and sent on the publisher's
`producer.added` frames as `attributes`.

**From the SDKs.**

- `@connorhoehn/lvs-client`: `LvsParticipantsClient({ endpoint, channelArn,
  token | getAuthToken })` has `listParticipants({ filterByState,
  filterByUserId, filterByPublished, maxResults, nextToken })` (always a page:
  `{ participants, nextToken, storeTruncated }`), `getParticipant(id)`,
  `revokePublish(id, { reason })`, `grantPublish(id, { reason })` and
  `createParticipantToken({ role, participantId, displayName, attributes,
  ttlSeconds })`. It sends whatever credential it is given, so the server's
  auth rule above decides what works; keep the stream key on a server.
  `LvsClient` has the same four participant calls with its own token.
  Attributes are checked against the bounds above before sending
  (`validateParticipantAttributes`, `LvsAttributesError`); refusals reject
  with `LvsRequestError` (`code` from the status: `LVS_FORBIDDEN`,
  `LVS_NOT_FOUND`, …). Remote participants carry the publisher's token
  attributes in `participant.attributes`.
- When the local participant is revoked, `LvsClient` releases its camera and
  screen publishers without a WHIP DELETE (LVS already closed them), stays
  in the stage, does not republish, and emits `publishRevoked` (`isLocal:
  true`); `canPublish` / `publishRevoked` read the state. A WHIP answered
  `403 publish_revoked` rejects with `code: 'LVS_PUBLISH_REVOKED'` and is
  never retried. After `publishGranted` the first WHIP calls
  `getAuthToken({ forceRefresh: true, reason: 'publish-granted' })`: a token
  provider must then return a token minted after the grant — for a
  `/api/sessions` participant, the result of `POST
  /api/sessions/:id/refresh-token`, now with the publisher role — not a
  cached one. The client does not publish on a grant by itself.
- LvsClient sends `X-LVS-SDK-Version: lvs-client/<version>` on WHIP and
  `?sdkVersion=` on the stage socket, which is the participant's
  `sdkVersion`.
- `@connorhoehn/lvs-react`: `useLVSHangout` returns `canPublish`,
  `publishRevoked`, `publishRevokedReason` and `startPublishing()`, and each
  member's `attributes` and `publishRevoked`. A revoke leaves the call up as
  a viewer with the hook's camera and microphone stopped; a rejoin while
  revoked joins as a viewer. With `refreshStageToken`, the refresh a grant
  needs is made before the next publish. `useLVSParticipants({ channelArn,
  authToken | getAuthToken, …filters })` lists participants and exposes
  `revokePublish` / `grantPublish` for an owner-level credential.

### Stream sessions and ingest health

The IVS `ListStreamSessions` / `GetStreamSession` history and the ingest
side of `GetStream`.

**What a session is.** A stream session opens when a channel's first
publisher track starts on the pod that owns the channel (the moment the
`stream.started` webhook fires) and ends when the last publisher track
closes. On a stage with several publishers it runs from the first publisher
in to the last publisher out; each publisher is a sub-record of the one
session (`publishers[]`, with `joinedAt`, `leftAt` and its own negotiated
ingest), so publishers joining and leaving never start new sessions. If the
channel goes empty and someone publishes again, that is a new session. An
encoder reconnect on a `broadcast` channel replaces the old publisher before
it closes (see Encoder reconnects), so it stays in the same session.

**Routes.** Both take the channel's stream key or the admin token;
participant and playback tokens get 403. Without Redis they answer 503.

- `GET /api/channels/:arn/stream-sessions` — newest first, paginated as
  above (`streamSessions`). Items: `{ streamId, channelArn, startTime,
  endTime, endReason, publisher }`.
- `GET /api/channels/:arn/stream-sessions/:streamId` — the full record:

```json
{
  "streamId": "st-4f0c…", "channelArn": "arn:…", "nodeId": "sfu-0",
  "startTime": "…", "endTime": null, "endReason": null, "lastSeenAt": "…",
  "publisher": { "participantId": "host", "credential": "streamKey" },
  "publishers": [{ "participantId": "host", "credential": "streamKey", "joinedAt": "…", "leftAt": null,
                   "ingest": { "video": { … }, "audio": { … } } }],
  "ingest": {
    "video": { "codec": "video/H264", "clockRate": 90000, "parameters": { "profile-level-id": "42e01f", "packetization-mode": 1 }, "layers": 1 },
    "audio": { "codec": "audio/opus", "clockRate": 48000, "channels": 2 }
  },
  "ingestSummary": { "sampleIntervalSeconds": 30, "samples": 12,
    "video": { "minBitrateBps": …, "avgBitrateBps": …, "maxBitrateBps": …, "samples": 12 },
    "audio": { … }, "packetsReceived": …, "packetsLost": …, "lossFraction": 0.0012, "lastSampleAt": "…" },
  "events": [{ "name": "stream.started", "eventTime": "…", "participantId": "host", "kind": "video", "producerId": "…" }],
  "eventsTruncated": false,
  "ingestHealth": { … }
}
```

`credential` is `streamKey`, `participantToken` or `admin`. `ingest` is the
first publisher's; it holds only what WHIP negotiation fixed: codec, RTP
clock rate, codec parameters, and for video the number of simulcast layers,
their rids and the scalability mode. `channels` is the negotiated value
(Opus always negotiates 2). There is no width, height or frame rate: the
negotiated parameters do not carry them. `ingestSummary` comes from sampling
the producers every 30 seconds (per-kind bitrate across all publishers, and
packet totals as of the last sample); it is null until the first sample.
`events` keeps the newest 200: `stream.started` / `stream.ended` per track,
`recording.started` / `recording.ended` (with `recordingId`) from the owner
pod's recorder, and stream health transitions: `stream.health.degraded`
(`reasons`, `bitrateBps`, `packetLossPct` when measured) and
`stream.health.recovered` (`bitrateBps`, `packetLossPct`). Health events
are capped at 40 per session, in degraded/recovered pairs;
`healthEventsTruncated: true` says more were left out. Health is degraded
when the channel's ingest bitrate is 30% or more below its peak since it
started publishing, or when packet loss over one 5-second check reaches 5%
(with at least 50 packets expected). Nothing frame-based is checked: the
`stream.health.degraded` webhook still carries `fps` and `keyframeGapSec`,
and `stream.health.recovered` carries `fps`, always null. `endReason` is
`publisher_left`, `stopped` (StopStream)
or `owner_lost` (below). `ingestHealth` is present only while the session
is live; the read is relayed to the owner pod, which samples it on demand.

**GetStream.** `GET /api/channels/:arn/stream` now also returns
`stream.streamId` (the open session, or null) and, to the stream key or the
admin token only, `stream.ingestHealth`:

```json
{
  "sampledAt": "…",
  "video": { "bitrateBps": 2480000, "packetsReceived": 91234, "packetsLost": 12, "packetLossFraction": 0.0039,
             "jitterMs": 4.2, "score": 10, "nackCount": 3, "pliCount": 1, "firCount": 0, "producers": 1 },
  "audio": { … },
  "producers": [{ "producerId": "…", "participantId": "host", "kind": "video", "codec": "video/H264",
                  "bitrateBps": 2480000, "packetLossFraction": 0.0039, "jitterMs": 4.2, "score": 10,
                  "roundTripTimeMs": null, "streams": 1, … }]
}
```

It is measured with mediasoup `producer.getStats()` when asked and cached
for 2 seconds, so polling does not reach the media worker more often than
that. `packetLossFraction` is the most recent RTCP interval's loss (worst
layer), `jitterMs` the interarrival jitter converted from RTP units, `score`
mediasoup's 0–10 stream score (worst layer). Resolution, frame rate and
keyframe interval are not reported: the SFU forwards RTP without decoding
it and the receive statistics have no frame counters. GetStream is
owner-routed (307 from a non-owner pod), so the answer is the owner's view.
Viewers (playback or subscriber tokens) get the same response without
`ingestHealth`.

**Lifecycle.**

- A pod that crashes leaves its session open. It is closed with
  `endReason: "owner_lost"` and `endTime` set to its last heartbeat
  (`lastSeenAt`, refreshed every 30 seconds) when the next session for the
  channel opens, or when it is read and its pod no longer holds the channel
  (the channel's owner lease names another pod or nobody, the pod has left
  the cluster, or it is the reading pod after a restart).
- History is kept per channel up to `LVS_STREAM_SESSIONS_MAX` sessions
  (default 100, at most 1000); the oldest are deleted when a new one opens.
- Deleting a channel (`DELETE /api/channels/:arn`, ending a session through
  `/api/sessions`, the reaper, admin prune) deletes its session history.
- Publishers of one channel split across pods (only possible when owner
  routing is bypassed, for example `X-SFU-Direct`) join the session the
  owner opened as sub-records; the session's summary, health and end are the
  owner pod's.

### Encoder reconnects

A WHIP publish with the stream key (or admin token) and no `?participantId=`
is keyed under one stable participant id, `whip-publisher`, **when the
channel is single-publisher by its configuration**: its recording profile is
`broadcast` (set it at create with `recordingConfiguration.recordingProfile`).
An encoder that drops and publishes again then replaces its previous session
immediately: the old transport closes, its producers send
`producer.removed`, its stream-quota slot is released, and new WHEP viewers
get the new session. On every other channel (no profile, `hangout`, `dm`,
stages) each anonymous stream-key publish is its own participant
`whip-<ms timestamp>`, so several encoders can publish at once; the old
session of a reconnecting encoder there lives on until ICE consent expires.
An explicit `?participantId=` always wins, and a second publish under the
same id replaces the first on any channel.

WHEP picks the newest live publisher session, and takes audio and video from
the same session when one has both. A viewer already attached to the old
session loses media when it is replaced: its consumers close. Viewers on the
stage socket (lvs-client) see `producer.removed` and re-subscribe on their
own; a plain WHEP player has to POST a new WHEP offer.

### Timed metadata

`POST /api/channels/:arn/timed-metadata` (AWS IVS PutMetadata) with
`{ payload, id?, when? }` — `payload` at most 1 KB, at most 5 calls per
second per channel; admin token, service token or the channel's stream key.
Answers `202 { ok, id, startMs, channelArn, hls, webrtc }`.

- **HLS viewers** get it as an `#EXT-X-DATERANGE` tag in the live playlist
  (and in every ABR rendition playlist), `ID` = the entry id, `START-DATE`
  = the call time (or `when`). The payload is in
  `X-COM-LIVE-VIDEO-PAYLOAD` and is **percent-encoded** (an HLS quoted
  string cannot carry quotes or newlines): call `decodeURIComponent()` on
  it. In-band ID3 instead of DATERANGE is opt-in
  (`HLS_INBAND_METADATA_ENABLED=true`).
- **WebRTC viewers** get a `timed.metadata` frame on the stage socket
  (below) with the raw, unencoded payload; lvs-client surfaces it as the
  `timedMetadata` event. A stage with no HLS output still gets the frame;
  the response then says `hls: false`.

### Clips

`POST /api/channels/:arn/clips` cuts a clip from a finished recording:

```json
{ "recordingId": "<recording id>", "startSeconds": 12.5, "endSeconds": 40, "accurate": false, "name": "goal" }
```

`startSeconds`/`endSeconds` are offsets into the recording (at most 60 s
apart, `CLIP_MAX_DURATION_SECONDS`); `accurate: true` re-encodes for
frame-accurate cut points instead of cutting on keyframes; `name` is
optional. Stream key, publisher JWT or admin token. Clips are listed at
`GET /:arn/clips`, fetched at `GET /:arn/clips/:clipId` and
`GET /:arn/clips/:clipId/download`, and removed with `DELETE`. Per-peer
recordings without a composed output, and live (DVR) clipping, are not
supported.

### Stage socket frames

`WS /api/channels/:arn/ws` sends JSON frames. Event frames carry `type`,
`channelArn`, `occurredAt` and `eventId`, with the event's fields at the top
level; the `subscribed` ack and `server.going-away` carry only the fields
listed:

| `type` | Fields | Notes |
|---|---|---|
| `subscribed` | `channelArn`, `producers` snapshot, `isOwner`, `memberId?`, `userId?` | Ack of `subscribe-channel` |
| `producer.added` / `producer.removed` | `producerId`, `participantId`, `kind`, … (`producer.added` also `displayName?`, `userId?`, `attributes?`, `state`) | Includes your own producers. `attributes` are the publisher token's attributes; the `subscribed` snapshot and the late-joiner replay carry them too |
| `participant.left` / `participant.disconnected` | `participantId`, `reason?`, `source?` | Another participant left or was kicked. Frames about your own participant id are not sent to you; a kicked client sees its transports and stage sockets close (4410) and its reconnects refused |
| `producer.state-changed` | `producerId`, `participantId`, `state` | e.g. `{ muted }` |
| `participant.publish-revoked` / `participant.publish-granted` | `participantId`, `userId?`, `reason?` | Publishing was revoked or granted (see *Participants and publish control*). Unlike other `participant.*` frames, also sent to the affected participant's own socket, so the client can stop or resume publishing |
| `recording.state.changed` | `isRecording`, `recordingId`, `startedAt` | |
| `active-speaker.changed` | `participantId` (null = nobody), `producerId`, `userId?` | Live only, never replayed |
| `audio.level` | `levels: [{ participantId, producerId, volume, level }]` | Batched, about 2 per second per room; an empty list means nobody is speaking. Live only |
| `timed.metadata` | `id`, `payload` (raw string), `startDate` | Timed metadata (above) |
| `viewer-count.changed` | `viewerCount`, `approximate` (no `eventId`) | The channel's audience (see *Viewer count*). Sent right after `subscribed` when known, then at most every couple of seconds and only on change. Live only |
| `server.going-away` | `reason`, `reconnect`, `retryAfterMs`, `occurredAt` | The pod is draining: re-open the socket after `retryAfterMs` (it lands on another pod) and re-publish / re-subscribe |

### Viewer count

Every pod counts its own audience per channel: committed WHEP transports
(one per viewer: the token identity, else the playback token's viewer, else
the transport) and HLS viewers, estimated as distinct manifest pollers seen
in the last `LVS_HLS_VIEWER_WINDOW_MS` (default 30 s; identity is the
playback token's viewer, else a hash of address and user agent, so viewers
behind one NAT with the same browser count once). Every
`LVS_VIEWER_COUNT_INTERVAL_MS` (default 2 s) each pod writes one number per
channel into `viewers:pods:{<arn>}` (a hash field per pod, stamped with its
write time); readers sum the fields that are fresh (three intervals, at least
6 s), so a pod that dies drops out of the count within seconds. Redis
traffic is per pod and per channel per tick, not per viewer.

- `GET /api/channels/:arn` returns the total as `concurrent_viewers`, and
  `GET /api/channels/:arn/viewers` as `{ concurrent_viewers, by_transport:
  { whep, hls } }`; GetStream returns it as `viewerCount`. A count that
  cannot be read (Redis down) is `null` / 503, never 0.
- The stage socket gets `viewer-count.changed` and the chat socket an EVENT
  `viewer-count:changed` (Attributes `ViewerCount`, `Approximate`). At most
  one frame per channel per interval, only when the count moved; from 1000
  viewers up it is rounded to three significant figures (`approximate:
  true`) and only sent when it moves by at least one rounding step.
- The open stream session records `peakViewers` (the highest total seen).
- `@connorhoehn/lvs-client`: `LvsClient` and `LvsChatClient` emit
  `viewerCountChanged` and expose `viewerCount`; `@connorhoehn/lvs-react`'s
  `useLVSHangout` and `useLVSChat` return `viewerCount` and
  `viewerCountApproximate`.

The count is approximate by construction: an HLS player whose requests are
spread over several pods counts once per pod, and a channel's audience is
only as fresh as the last tick.

### Stage socket close codes

| Code | When | Reconnect? |
|---|---|---|
| 1001 | The pod is draining (after `server.going-away`) | Yes, after `retryAfterMs` |
| 4401 | `subscribe-channel` without a token, or with an invalid one | Not with the same token |
| 4403 | The token is for another channel, or the participant is on the channel's deny list (kicked) when it subscribes. An `error` frame with `code: 403` comes first | No |
| 4410 | The subscribed participant was kicked while connected. Sent on every pod that holds one of their sockets, after an `error` frame with `code: 403`; the token's other identities are denied too, so a re-minted token is also refused | No: the subscribe would be refused with 4403 |

### Chat

`WS /api/channels/:arn/chat/socket` speaks the AWS IVS Chat wire protocol.
What a client has to implement (tokens, frames, error codes, close codes and
which of them must not auto-reconnect, the HTTP control-plane routes and
their credentials) is in [docs/chat-client-contract.md](chat-client-contract.md).
Two server-side features need setup by the channel owner:

**Message review handler** (IVS room `messageReviewHandler`, here a webhook
URL instead of a Lambda). `PUT /api/channels/:arn/chat/message-review-handler`
with `{ "uri": "https://...", "fallbackResult": "ALLOW", "timeoutMs": 1000 }`
(admin token, service token or the channel's stream key). `uri` is required
(at most 2048 characters) and is checked like a webhook target: it must
resolve to a public address unless its host is in
`LVS_WEBHOOK_ALLOWED_HOSTS`, and it is checked again before every call, with
the connection pinned to the checked address. `fallbackResult` is `ALLOW`
(default) or `DENY`. `timeoutMs` is an integer from 50 to
`CHAT_REVIEW_MAX_TIMEOUT_MS` (default 3000); unset it is 1000. `GET` returns
the configuration, `DELETE` removes it. It is stored in Redis, so every pod
applies it from the next message.

Every message sent on the channel is then POSTed to the handler before it is
stored or delivered:

```json
{ "MessageId": "<24 hex>", "Content": "hi", "Attributes": {}, "RoomArn": "<channel arn>",
  "Sender": { "UserId": "alice", "Attributes": {} } }
```

The handler answers 2xx with JSON:

```json
{ "ReviewResult": "ALLOW", "Content": "hi (optional rewrite)", "Attributes": {} }
```

`ReviewResult` is `ALLOW` or `DENY`. On `ALLOW`, `Content` and `Attributes`
replace the message's when present (they must still pass the chat message
limits). On `DENY` the message is dropped and only the sender gets
`ERROR 406`. The request is signed like webhooks: `X-Webhook-Timestamp` and
`X-LVS-Signature-V2: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + body)>`
with `LVS_WEBHOOK_SECRET` (verify it as shown under Webhooks). The body-only
`X-LVS-Signature` is not sent. With `NODE_ENV=production` and no secret no
call is made.

The fallback result is applied instead when the handler does not answer
within `timeoutMs`, answers non-2xx, non-JSON, more than 16 KB, an unknown
`ReviewResult` or a rewrite that breaks the limits; when its address fails
the check; when an unsigned call is refused; when this pod already has
`CHAT_REVIEW_MAX_IN_FLIGHT` (32) calls in flight for the channel; and while
the circuit breaker is open. The breaker opens after
`CHAT_REVIEW_BREAKER_FAILURES` (5) consecutive failures and skips the handler
for `CHAT_REVIEW_BREAKER_COOLDOWN_MS` (30 s); then one trial call decides
whether it closes. In-flight counts and the breaker are per pod. Send limits
are applied before the handler is called, and one sender's messages are
delivered in the order they were accepted.

**Moderation log.** Every moderation action on a channel is recorded:
message deletes and user disconnects (WS actions and HTTP), bans and
unbans, slow-mode changes, review-handler changes, pins and unpins. Read it
with `GET /api/channels/:arn/chat/moderation-log?maxResults=&nextToken=`
(admin token, service token or the channel's stream key), newest first;
`maxResults` is 1–100 (default 50) and `nextToken` is returned while there
are more. An entry:

```json
{ "seq": 42, "time": "<ISO-8601>", "action": "BAN_USER",
  "actor": { "userId": "server", "credential": "streamKey" },
  "target": { "userId": "bob" }, "reason": "spam", "details": { "durationSeconds": 600 } }
```

`action` is one of `DELETE_MESSAGE`, `DISCONNECT_USER`, `BAN_USER`,
`UNBAN_USER`, `SET_SLOW_MODE`, `CLEAR_SLOW_MODE`, `SET_REVIEW_HANDLER`,
`CLEAR_REVIEW_HANDLER`, `PIN_MESSAGE`, `UNPIN_MESSAGE`. `actor.credential`
is how the actor authenticated: `chatToken` (a moderator's chat token; the
`userId` is theirs), `admin`, `service`, `streamKey`, `participantToken` (a
publisher stage token on the ban routes; the `userId` is the token's
subject), or `unknown`. Server credentials have `userId: "server"`.
`target` holds `messageId` and/or `userId`; `reason` and `details` are
present when there is something to say. `seq` numbers the channel's entries
and is the paging cursor, so pages do not shift while new entries arrive.
The newest `CHAT_MODERATION_LOG_MAX` (default 1000) entries are kept per
channel, in Redis (in pod memory without Redis); an entry that cannot be
written is dropped with a warning and never fails the action. Channel
deletion removes the log.

The full API surface is exercised by `scripts/validate-full-lifecycle.sh`
(end-to-end WHIP → mesh → recording → WHEP loop) and the shapes are
asserted in unit tests under `test/api/channels/`.

---

## Auth setup

LVS supports three credential types:

1. **Admin token** (`ADMIN_TOKEN`) — bearer auth on `/api/admin/*`.
   Single shared secret. Required for channel CRUD and any admin op.

2. **Stream key** — per-channel secret returned by `POST /api/channels`
   as `streamKey`. Used as the bearer token on `POST /api/channels/:arn/whip`.
   The shim/SDK consumer holds this; clients don't.

3. **JWT** — RS256 (HS256 only with `LVS_JWT_HS256_ALLOWED=true`). Issued
   by `/api/channels/:arn/participant-tokens` (and `/api/sessions/:id/join`)
   and verified by WHIP (publisher role) and WHEP (either role). Public keys
   are served at `/api/.well-known/jwks.json`. `ADMIN_TOKEN` is not accepted as a
   stage token when `NODE_ENV=production`.

4. **Playback token** — short-lived, per-channel, audience `playback`.
   Minted by `POST /api/channels/:arn/playback-tokens`; the viewer
   credential for WHEP, HLS, DVR and recording media. The body may name
   the viewer (`viewerId`, 1–128 characters) and a `viewerSessionVersion`
   (non-negative integer, default 0) so the session can be revoked.

Every `/api/channels/:arn/*` route needs one of these for that arn: reads
take any of them, writes need the stream key, a publisher JWT or the admin
token, `DELETE /api/channels/:arn` needs the ops or admin token, and
StopStream (`POST /api/channels/:arn/stream/stop`) needs `OPS_TOKEN` (the
admin token only while `OPS_TOKEN` is unset).
Session (call) channels are created `PRIVATE`.

### Playback credentials

Send the credential as `Authorization: Bearer <token>`:

- **WHEP** is a `fetch`, so set the header on the POST, PATCH and DELETE
  (`@connorhoehn/lvs-client` does).
- **HLS** with hls.js:
  `new Hls({ xhrSetup: (xhr) => xhr.setRequestHeader('Authorization', `Bearer ${token}`) })`
  (or `fetchSetup` when using the fetch loader).
- **Recording media** (`/recordings/:id/segments/*`, recording thumbnails,
  DVR, clip download, live `thumbnail.jpg`) are loaded by `<video>`/`<img>`
  elements, which cannot send headers, so those GETs also accept a playback
  token as `?token=<playback token>`. Only playback tokens are read from the
  query string.

### Viewer sessions and revocation

`POST /api/channels/:arn/viewer-sessions/revoke` with `{ viewerId,
viewerSessionVersionsLessThanOrEqualTo? }` is AWS IVS `RevokeViewerSession`:
every playback token for that channel naming that viewer with a version at
or below the given one (default 0) is refused from then on, on every pod,
with `403 { code: "VIEWER_SESSION_REVOKED" }` on WHEP and HLS, and the
viewer's open WHEP transports are closed. To let the viewer back, mint a
token with a higher `viewerSessionVersion`. A token names its viewer by
`viewerId`, or by `viewerSession` when it has no `viewerId`. Credential:
the channel's stream key, the admin token or the ops token. Response:
`{ channelArn, viewerId, viewerSessionVersionsLessThanOrEqualTo, expiresAt }`.

The revocation lives in Redis for the playback-token maximum TTL
(`LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS`), after which every token it covered has
expired anyway. WHEP checks Redis on each request; HLS manifest and segment
requests check an in-memory copy that the revoke reaches over the cluster
pubsub at once and that is rebuilt from Redis every
`LVS_VIEWER_REVOCATION_SYNC_MS` (default 5 s). HLS segments the player has
already downloaded keep playing; the next request is refused. Only playback
tokens are covered: participant JWTs are revoked with the deny list
(kick), and a public channel can still be watched without any token.

### Playback restrictions (origin and country)

A channel may carry a `playbackRestrictionPolicy` (IVS
`PlaybackRestrictionPolicy`), set with `PATCH /api/channels/:arn`:

```json
{ "playbackRestrictionPolicy": {
    "allowedOrigins": ["https://watch.example.com"],
    "allowedCountries": ["US", "CA"],
    "enableStrictOriginEnforcement": false } }
```

It is checked on every WHEP and HLS playback request, public channels
included, before any credential, and a refusal is `403` with `code`
`ORIGIN_NOT_ALLOWED`, `ORIGIN_REQUIRED`, `COUNTRY_NOT_ALLOWED` or
`COUNTRY_UNKNOWN`. An empty list (or `"*"`) means no restriction.

- **Origins** are `scheme://host[:port]`, compared case-insensitively. A
  request with an `Origin` header must match; one without is allowed unless
  `enableStrictOriginEnforcement` is true. Browsers omit `Origin` on
  same-origin GETs and on native `<video>` HLS (Safari), so strict mode
  refuses those players. Any non-browser client can send whatever `Origin`
  it likes: this stops embedding on other sites, it is not authentication.
- **Countries** depend on the edge. LVS has no GeoIP database; it reads the
  viewer's ISO country code from a header the CDN or load balancer sets
  (`LVS_PLAYBACK_COUNTRY_HEADER`, default `CloudFront-Viewer-Country`), and
  only when the request reached the pod through a trusted proxy as
  `RATE_LIMIT_TRUSTED_HOPS` / `RATE_LIMIT_TRUSTED_PROXIES` define it (the TCP
  peer must be trusted). Without that configuration the header is ignored,
  because a client could send it. When the country is unknown,
  `LVS_PLAYBACK_COUNTRY_MISSING` decides: `deny` (default) or `allow`. Make
  sure the edge strips any client-supplied copy of the header and always
  sets its own; a path to the pod that bypasses the edge either fails closed
  or, with `allow`, is unrestricted.

### RS256 + JWKS

Place private keys in `JWT_KEY_DIR`:

```
$JWT_KEY_DIR/
  private.pem            # active signing key
  private-rotation.pem   # next key (optional, rotation-in-progress state)
```

The JWKS endpoint serves the public halves of both. Rotate keys with
`POST /api/admin/keys/rotate` (needs `OPS_TOKEN`, with `ADMIN_TOKEN` as the
fallback). The new key becomes active and the previous one stays in the JWKS
for `KEY_GRACE_PERIOD` seconds (default 3600) so already-issued tokens keep
verifying. When `JWT_KEY_DIR` is writable the new key is saved there as
`private-<kid>.pem` so it survives a pod restart.

---

## Recording config (per channel)

Recording is gated per channel via the `recordingConfiguration` field
on `POST /api/channels`:

```json
{
  "name": "my-stream",
  "recordingConfiguration": {
    "enabled": true,
    "destination": "local",
    "format": "fragmented-mp4"
  }
}
```

- `destination: 'local'` writes to `$RECORDING_DIR/<arn>/<recordingId>.mp4`.
- `destination: 's3'` uploads via the S3 client when `S3_ENDPOINT` +
  credentials are present.
- `format: 'fragmented-mp4'` (the default since K15) survives abnormal
  ffmpeg exit — the moov atom is in every fragment rather than only at
  clean shutdown.

### Interval thumbnails

The IVS `thumbnailConfiguration` goes inside `recordingConfiguration`
(`PUT /api/channels/:arn/recording-config` or channel create):

```json
{
  "enabled": true,
  "thumbnailConfiguration": {
    "recordingMode": "INTERVAL",
    "targetIntervalSeconds": 10,
    "storage": ["SEQUENTIAL", "LATEST"],
    "resolution": "HD"
  }
}
```

- `recordingMode`: `INTERVAL` or `DISABLED`. `targetIntervalSeconds`: 1–60
  (default 60). `storage`: `SEQUENTIAL` and/or `LATEST` (default
  `["SEQUENTIAL"]`). `resolution`: `LOWEST_RESOLUTION` (360p), `SD` (480p),
  `HD` (720p), `FULL_HD` (1080p); omit for source size. Thumbnails are
  scaled down, never up. Anything else is a 400; `null` removes the block.
- **Difference from IVS:** a channel with no `thumbnailConfiguration`
  records no interval thumbnails (IVS defaults to `INTERVAL` every 60 s).
  A block that omits fields gets the IVS defaults.
- Layout, in the recording's own storage directory (S3 keys get the
  channel's `s3.prefix` in front; a `local` destination keeps them under
  `$RECORDING_DIR/<arnSafe>/<recordingId>/`):
  `<arnSafe>/<recordingId>/media/thumbnails/thumb<N>.jpg` (N from 0, no gaps)
  and `<arnSafe>/<recordingId>/media/latest_thumbnail/thumb.jpg` (overwritten).
  The retention GC deletes them with the recording.
- The finished recording record has `intervalThumbnails`: `count`,
  `targetIntervalSeconds`, `resolution`, `heightPx`, `keyPrefix`,
  `latestKey`, `firstCapturedAt`, `lastCapturedAt`, `skippedCount`,
  `failedCount`, `source`.
- `GET /api/channels/:arn/recordings/:id/thumbnails` (Bearer: admin token,
  stream key, stage or playback token for the channel) lists them with URLs,
  oldest first, `maxResults` (1–100, default 50) / `nextToken`. S3 URLs are
  presigned (`RECORDING_PRESIGN_EXPIRES_SECONDS`); local ones point at
  `GET /api/channels/:arn/recordings/:id/media/thumbnails/thumb<N>.jpg` and
  `.../media/latest_thumbnail/thumb.jpg`, which also take `?token=<playback token>`.
  A running recording is listed only by the pod recording it.
- Frames come from the channel's live snapshot pipeline (no second decoder);
  it keeps running for a recording even if live thumbnails are disabled. A
  per-participant (hangout) recording is thumbnailed from one participant:
  the earliest video publisher still present, switching when they leave.
  There is no active-speaker selection, and the composed grid does not exist
  until after the call, so it is never the source.
- Interval thumbnails never fail or delay a recording: a slot is skipped
  when the previous capture is still running or there is no new frame, and
  failed uploads are counted, not retried
  (`sfu_recording_interval_thumbnails_total{outcome,reason}`).

The `recording-gc` worker (leader-elected via `SingletonManager`) sweeps
expired recordings every `RECORDING_GC_TICK_MS`. The worker is always
active; exactly one pod in the cluster runs the sweep (leader-elected via
distributed-core Raft). `RECORDING_GC_ENABLED` defaults to `true`; set
to `false` to disable.

---

## Rate limits & admission control

LVS has three layers of protection against burst traffic:

1. **Route rate limits** (`src/middleware/rateLimit.js`) — a sliding
   window per route on WHIP/WHEP signaling and the control-plane routes
   (token minting, SendEvent, bans and slow mode, taps, compose, key
   rotation, channel create/delete, session create/join/refresh). The
   decision is made atomically in Redis, so the budget is shared by every
   pod; if Redis is unreachable each pod falls back to an in-memory window
   (each pod then admits the full budget) and logs a warning. Callers with
   a verified credential (stage/chat/playback token, stream key) get their
   own bucket; requests with no credential or one that fails verification
   are charged to the client address at a stricter limit, so failed auth
   is throttled too. `ADMIN_TOKEN`, `OPS_TOKEN` and `LVS_SERVICE_TOKEN`
   callers are exempt. A refused request gets 429 with `Retry-After`.
   Limits per route are in `src/middleware/rateLimitProfiles/profiles.js`;
   `RATE_LIMIT_PROFILE` picks the set: `production` (default),
   `hangout-dev` (every limit ×10, for local multi-tab testing) or
   `legacy-ip` (the old per-address WHIP/WHEP limits only). The client
   address is the TCP peer unless proxies are trusted:
   `RATE_LIMIT_TRUSTED_HOPS=N` trusts up to N `X-Forwarded-For` hops and
   `RATE_LIMIT_TRUSTED_PROXIES` (IPs/CIDRs) limits trust to those
   addresses. Behind an ingress set both (e.g. `1` and the VPC CIDR), or
   every client shares the ingress's bucket. Refusals are counted in
   `lvs_http_rate_limited_total{route,key_kind,backend}`.
2. **AdmissionGate** — cluster-wide cap on in-flight signaling
   negotiations. Configurable via `ADMISSION_GATE_CAPACITY` (default
   100). Saturated requests return 503 + `Retry-After: 1`.
3. **QuotaEnforcer** — per-account concurrent-stream and per-channel
   viewer-limit checks against `MAX_CONCURRENT_STREAMS` /
   `MAX_VIEWERS_PER_CHANNEL`.

Metrics for each:
- `lvs_admission_gate_inflight`, `lvs_admission_gate_capacity`,
  `lvs_admission_gate_rejected_total`
- `dcore_router_owned_locally` (channels owned by this pod)
- `whip_request_duration_seconds` (histogram with outcome label)

---

## Operator surfaces

### Admin endpoints (`Authorization: Bearer $ADMIN_TOKEN`)

- `GET /api/channels` — list channels (paginated, see Pagination above)
- `POST /api/admin/cleanup/all` — prune stale cluster nodes + orphan
  recordings; needs `OPS_TOKEN` (or `ADMIN_TOKEN` while `OPS_TOKEN` is unset)
- `DELETE /api/admin/channels/:arn/participants/:participantId` — admin
  disconnect; needs `OPS_TOKEN` (or `ADMIN_TOKEN` while `OPS_TOKEN` is unset).
  Cluster-wide and sticky: the participant is denylisted for 24 h (every
  pod closes its transports; WHIP, WHEP and the stage socket refuse it) and
  stage sockets get `participant.disconnected`. Response `{ ok, arn,
  participantId, transportsClosed, transportsAttempted, reason, denylisted }`
  (counts are the answering pod's).
- `DELETE /api/admin/channels/:arn/chat-users/:userId` — disconnect a user
  from chat; needs `OPS_TOKEN` (or `ADMIN_TOKEN` while `OPS_TOKEN` is unset)
- `GET /api/admin/diagnose/:arn` — one channel's state across all pods
  (transports, producers, viewers)
- `GET /api/admin/webhooks/dead-letters?limit=N` — webhook deliveries that
  will not be retried any more (see "Webhooks" below)
- `POST /api/admin/webhooks/dead-letters/:id/replay` — redeliver one; needs
  `OPS_TOKEN` (or `ADMIN_TOKEN` while `OPS_TOKEN` is unset)

### Webhooks

LVS POSTs channel events to the channel's `webhookUrl` and to every global
subscription registered through `POST /api/event-subscriptions`. Global
subscriptions are stored in Redis, so every pod delivers to them and they
survive restarts; a change made on one pod takes effect on the others within
about 5 s. Without Redis they live in the registering pod's memory and are
written to Redis when it comes back.

**Body (native format):** `{ id, type, channelArn, occurredAt, data, sequence }`.
`sequence` is a per-channel counter, shared by all event types and all pods,
that increases by one per event. A jump means you missed an event (or your
filter excludes some types); a lower number than one already seen means a
retry arrived out of order — deduplicate on `id`. It is absent when LVS could
not reach Redis, and restarts at 1 for a channel silent for 30 days. The same
value is sent as the `X-LVS-Sequence` header.

**Signatures.** Deliveries are signed with `LVS_WEBHOOK_SECRET` (or the legacy
`WEBHOOK_HMAC_SECRET`). Two headers are sent:

| Header | Value | Covers |
|---|---|---|
| `X-LVS-Signature` | `sha256=<hex HMAC-SHA256(secret, body)>` | the raw body only |
| `X-LVS-Signature-V2` | `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + body)>` | the timestamp and the raw body |
| `X-Webhook-Timestamp` | ISO-8601 send time | nothing (informational) |

`X-LVS-Signature` does not cover the timestamp, so a captured delivery can be
replayed with a fresh `X-Webhook-Timestamp`. Verify V2 instead:

```js
const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.get('x-lvs-signature-v2')) || [];
const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
const fresh = Math.abs(Date.now() / 1000 - Number(t)) <= 300;
const ok = v1 && fresh && crypto.timingSafeEqual(Buffer.from(v1, 'hex'), Buffer.from(expected, 'hex'));
```

Compute the HMAC over the raw request bytes, not re-serialized JSON. Both
headers are sent for now; `X-LVS-Signature` will be removed only after every
receiver verifies V2.

With `NODE_ENV=production` and no signing secret, LVS refuses to send: each
event is logged, counted and dead-lettered instead. Outside production it is
sent unsigned.

**Retries and dead letters.** A failed delivery (transport error or non-2xx)
is retried after 5 s, 15 s, 60 s and 300 s (5 attempts in all). After the
last attempt — or when the retry queue (Redis) is unavailable, or an unsigned
send is refused — the delivery goes to a dead-letter list in Redis (newest
1000 kept; held in pod memory while Redis is down). Each entry has the event,
target URL, attempt count, last error, HTTP status and timestamps. Replay
sends the same event (same `id` and `sequence`) with a fresh retry cycle.

### Cluster snapshot

`GET /api/cluster/snapshot` returns: members, statuses (`ALIVE` /
`SUSPECT` / `DEAD`), per-node load, owned-resource counts, election
leaders. Polled by the admin UI cluster dashboard every 5 s.

### Health probes

- `GET /api/health/live` — liveness. Calls `mediasoup.worker.getDump()` with
  1 s timeout; a wedged worker → 503. Suitable for k8s `livenessProbe`.
- `GET /api/health/ready` is for `readinessProbe`; it also short-
  circuits to 503 when the pod is draining.

### Metrics (Prometheus)

`GET /api/metrics` returns the full SFU surface plus `dcore_*` cluster
metrics. See `src/observability/cluster-metrics.js` for the inventory.
The Grafana dashboard lives at `k8s/base/grafana.yaml`.

---

## Migration from AWS-IVS

| IVS concept | LVS equivalent | Notes |
|---|---|---|
| Channel | Channel | Same ARN-shaped identifier (`arn:local:ivs:channel/<uuid>`) |
| Stream key | Stream key | Returned by `POST /api/channels`; same Bearer-token shape |
| Ingest endpoint | `POST /api/channels/:arn/whip` | RFC 9725 WHIP body (SDP) |
| Playback URL | `GET /api/channels/:arn/hls/playlist.m3u8` | Standard HLS pull |
| `PutMetadata` | `POST /api/channels/:arn/timed-metadata` | HLS: DATERANGE with a percent-encoded payload (in-band ID3 opt-in); WebRTC: `timed.metadata` stage frame |
| `StopStream` | `POST /api/channels/:arn/stream/stop` | Ops token |
| `CreateRecordingConfiguration` | `recordingConfiguration` on `POST /api/channels` | Local + S3 destinations |
| `DisconnectParticipant` | `DELETE /api/admin/channels/:arn/participants/:participantId` | Participant id in the path; optional `reason` in the body |
| IVS Chat | `WS /api/channels/:arn/chat/socket` | IVS Chat wire-protocol; auth via chat-token endpoint; client contract in [chat-client-contract.md](chat-client-contract.md) |
| `GetStream` | `GET /api/channels/:arn/stream` | LIVE/OFFLINE, `streamId`, viewer count; `ingestHealth` (bitrate, loss, jitter, score, NACK/PLI) for owner credentials. No resolution or frame rate |
| `ListStreamSessions` / `GetStreamSession` | `GET /api/channels/:arn/stream-sessions[/:streamId]` | Stream key or admin. See Stream sessions and ingest health |
| `ListParticipants` / `GetParticipant` | `GET /api/channels/:arn/participants[/:participantId]` | Admin, service token or stream key; participant tokens get a reduced view. Per channel, not per stage session. See Participants and publish control |
| `CreateParticipantToken` `attributes` | `attributes` on `POST /api/channels/:arn/participant-tokens` | 1 KB total, string values |
| (no IVS equivalent) | `POST /api/channels/:arn/participants/:id/revoke-publish` / `grant-publish` | Stop a participant publishing without disconnecting it; grant is the promote path |
| EventBridge events | `webhookUrl` per channel | LVS dispatches `stream.started`, `stream.ended`, `recording.completed`, `participant.publish-revoked` / `-granted` (detail-type `IVS Stage Update`), etc. |

### Web Broadcast SDK shim (deprecated)

`web-broadcast-shim/` still exists for back-compat with `@amazon-ivs/stage-sdk`
consumers, but is **deprecated**. New code should use the LVS-native SDK at
`packages/lvs-client/` (`@connorhoehn/lvs-client`). See
[`docs/migration/web-broadcast-shim-to-lvs-client.md`](./migration/web-broadcast-shim-to-lvs-client.md)
for the side-by-side recipe.

### Player

LVS does not ship a player shim. Use `hls.js` directly against
`/api/channels/:arn/hls/playlist.m3u8`, sending the credential as a Bearer
header (see "Playback credentials"). For consumers that previously bound
to IVS Player's `TEXT_METADATA_CUE`, read DATERANGE tags via hls.js
`frag-changed` events instead (`@amazon-ivs/player`'s `TEXT_METADATA_CUE`
only fired on in-band ID3, not DATERANGE).

---

## Multi-tenant adoption

LVS's quota system is account-keyed but defaults every request to the
single `'default'` account. To enable per-tenant quotas:

1. Add `accountId` to your channel-create payload — the channel store
   will store it on the channel record.
2. Issue JWTs with an `accountId` claim — the quota middleware reads it
   when the channel has no `accountId` (e.g. legacy channels).

The resolution priority in `src/middleware/quotaMiddleware.js` is:
`channel.accountId` → `req.token.accountId` → `'default'`.

`MAX_CONCURRENT_STREAMS` and `MAX_VIEWERS_PER_CHANNEL` are global per
pod today; for per-tenant overrides, extend `QuotaEnforcer` to read
limits from a per-account config service.

---

## Feature status

All features are always active — both `USE_DISTRIBUTED_CORE` and
`USE_DCORE_PEER_MESSAGING` have been removed; distributed-core is the only
coordination mode, mesh-pipe RPC always rides PeerMessaging.

| Feature | Status |
|---|---|
| WHIP / WHEP / HLS / Recording | ✅ always on |
| IVS Chat WS | ✅ always on |
| Stage SDK discovery WS | ✅ always on |
| JWKS endpoint (`/api/.well-known/jwks.json`) | ✅ always on |
| Cross-pod stream-events fan-out | ✅ always on (clusterAdapter.pubsub) |
| `recording-gc` retention worker | ✅ always on (leader-elected) |
| In-process `channel-reaper` singleton | ✅ always on (leader-elected) |
| Raft-backed channel ownership router | ✅ always on |
| Mesh pipe RPC over PeerMessaging | ✅ always on |

---

## Autoscaling

The shipped HPA at `k8s/base/sfu-hpa.yaml` uses four signals in priority
order — HPA picks the MAX desired replicas across them, so adding signals
can only increase responsiveness:

1. **`lvs_admission_gate_utilization`** (target `0.70`) — primary SFU signal,
   the fraction of admission-gate slots in use. Climbing toward 1.0 means
   the pod is at its signaling-handshake capacity wall and new WHIP/WHEP
   requests will start 503'ing.
2. **`lvs_active_sessions`** (target `25` per pod) — producer+consumer
   count. Tracks sustained media load. Calibrated from a
   dev-cluster load measurement; raise to 100-200 on c5.xlarge-class
   hardware.
3. **`lvs_mediasoup_worker_cpu_pct`** (target `0.70`) — true SFU CPU,
   sourced from the C++ worker's `getResourceUsage()`. The HPA's
   `cpu` resource metric only measures the Node.js process and undercounts
   transcode load by ~10×; this is the corrective signal.
4. **CPU** (target `70%`, Resource type) — catch-all for Node-side work.

HPA picks the MAX desired replicas across signals, so adding the SFU
metrics never de-triggers a CPU-based scale-up.

The custom metrics (1 + 2) are Prometheus gauges; for HPA to consume them
you need:

```sh
# 1. Prometheus is already in k8s/base/prometheus.yaml. Confirm it scrapes
#    /api/metrics on each SFU pod (see prometheus-config ConfigMap).
# 2. Install prometheus-adapter to surface Prometheus gauges as
#    custom-metrics-api resources.
helm install prometheus-adapter prometheus-community/prometheus-adapter \
  --namespace prometheus \
  --set prometheus.url=http://prometheus.live-streaming \
  --set prometheus.port=9090 \
  --set rules.custom[0].seriesQuery='lvs_admission_gate_utilization{namespace!="",pod!=""}' \
  --set rules.custom[0].resources.overrides.namespace.resource=namespace \
  --set rules.custom[0].resources.overrides.pod.resource=pod \
  --set rules.custom[0].name.matches='lvs_admission_gate_utilization' \
  --set rules.custom[0].metricsQuery='avg_over_time(<<.Series>>{<<.LabelMatchers>>}[1m])'
# Repeat the rules.custom[N] block for:
#   - lvs_active_sessions
#   - lvs_mediasoup_worker_cpu_pct
```

When the adapter isn't installed, HPA logs `unable to fetch metric` for
the custom signals and falls back to CPU. The cluster keeps working.

### Distributed-core RebalancePolicy

Beyond HPA-driven replica changes, the SFU runs a periodic
`RebalancePolicy` (`src/app.js` near the clusterAdapter init) that walks
locally-owned channels and transfers ownership to less-loaded peers when
this pod's weighted-cost score is above the cluster mean.

Tunable via env:

| Variable | Default | Notes |
|---|---|---|
| `REBALANCE_INTERVAL_MS` | `30000` | How often the policy walks owned resources. Lower → faster convergence + more network chatter. |
| `REBALANCE_THRESHOLD_ABOVE_MEAN` | `0.30` | Pod must be >30% above cluster mean (AND P95-over-60s must agree) before transferring. Higher → less thrashing, slower convergence. |
| `REBALANCE_MAX_TRANSFERS_PER_SECOND` | `2` | Throttle for transfer storms. Each transfer re-pipes a producer; 2/s is gentle. |

Combined: HPA adds/removes pods on the time-scale of minutes;
RebalancePolicy redistributes existing channels on the time-scale of
the configured interval. The two are complementary — HPA changes the
denominator, RebalancePolicy moves the numerator.

## Capacity sizing

A first measured baseline came from a
3-pod colima dev cluster: 7 publishers × ~23 visible consumers, 13 Mbps
peak egress per pod, no 5xx, no CPU budget breach. **This is a dev-laptop
number, not production sizing.** For real-hardware tuning, re-run
`scripts/validate-sustained-load.sh` on your target node pool before
committing HPA targets. The IVS-parity surface targets **50 publishers ×
500 viewers per pod**; that needs c5.xlarge-class hardware (colima can't
host it).

For now, anchor sizing on:
- **CPU:** ~1 vCPU per 5 publishers + 50 viewers (h264-only, no
  transcode). Add 1 vCPU per active ABR ladder.
- **Memory:** ~512 MiB baseline + ~2 MiB per active transport
- **Network:** publisher-bitrate × (1 + viewer-count). Recording adds
  another 1× to local disk or S3.
- **Disk:** for local recording — segment-size × retention-days × stream-count.

The `lvs_admission_gate_inflight` gauge plus
`whip_request_duration_seconds` histogram are the operational signals
to watch for headroom.

---

## Where to look when things go wrong

- **No cross-pod media** in dcore mode: check `SEED_NODES` env, gossip
  TCP 4101 reachability between pods, `dcore_cluster_size` gauge.
- **WHEP 503s during deploys:** drain behavior — pod is rejecting new
  viewers while it exits. Reduce `DRAIN_TIMEOUT_MS` if false-positive.
- **Recording 0-byte files:** legacy `+delay_moov` issue (fixed in K15)
  or disk pressure (`RECORDING_MIN_FREE_GB`).
- **WHIP fails immediately with 415:** body wasn't `application/sdp`.
- **Singleton workers not running** in dcore mode: check
  `lvs_singleton_leader{group="recording-gc"}` — exactly one pod
  should report `1`.

For deep dives, the validators under `scripts/validate-*.sh` are
oracles for which subsystems pass; `validate-full-lifecycle.sh` is the
canonical end-to-end check.
