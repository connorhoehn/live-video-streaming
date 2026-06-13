# Cross-Repo Contract Drift Audit — 2026-06-13

Scope: `live-video-streaming` (LVS) ↔ `websocket-gateway` (WSG) ↔ `platform-api` (PA)
and the `packages/lvs-client` + `packages/lvs-react` sibling SDKs.

---

## TL;DR

1. PA calls six LVS HTTP endpoints by hard-coded path convention; none have a machine-readable schema. The `recording.completed` webhook payload has grown 4 optional fields (`composedUrl`, `tracks`, `recordingProfile`, `profileVersion`) that PA silently ignores if absent — version skew is survivable but undocumented.
2. The HMAC secret for the LVS→PA webhook is named `WEBHOOK_HMAC_SECRET` on the LVS side but `LVS_WEBHOOK_SECRET` on the PA side. They match today only because the bootstrap wires the same secret at deploy time; a rename either side silently drops HMAC validation and the recording never hits DDB.
3. WSG frontend hits `GET /api/channels/:arn/ready` and `GET /api/channels` directly against `VITE_VIDEO_ENDPOINT`, bypassing the PA auth stack — there is no auth gate on those two routes on the LVS side. Any PA-side auth model change that tries to centralize channel access control will not cover these two browser→LVS direct calls.

---

## 1. HTTP Routes — Consumer Map

### platform-api → LVS (server-to-server via `VIDEO_API_URL`)

| Endpoint | Method | File | Notes |
|---|---|---|---|
| `/api/sessions` | POST | `routes/videoSessions.ts:219` | find-or-create session; body `{lobbyName, findOrCreate, creatorId, recordingConfiguration}` |
| `/api/sessions/:arn/join` | POST | `routes/videoSessions.ts:355` | mint participant token; body `{userId, displayName, role}` |
| `/api/sessions/:arn/end` | POST | `routes/videoSessions.ts:467` | soft-end / ref-count leave; body `{participantId}` |
| `/api/sessions/:arn/refresh-token` | POST | `routes/videoSessions.ts:582` | rotate a participant JWT mid-call; body `{participantId, role?}` |
| `/api/channels/:arn/participants/:pid` | DELETE | `routes/videoSessions.ts:93` | reap (fast-path transport close) |
| `/api/channels/:arn/recording` | GET | `routes/videoSessions.ts:670` | live recording state poll; returns `{isRecording, recordingId?, startedAt?}` |
| `/api/channels/:arn/playback-tokens` | POST | `routes/recordings.ts:145` | mint playback JWT; body `{ttlSeconds}`; returns `{token, expiresAt}` |
| `/api/channels/:arn/recordings/:id/segments/:filename` | GET | `routes/recordings.ts:383` | transcript JSON fetch for transcription summary consumer |
| `/api/event-subscriptions` | GET / POST | `lib/lvs-webhook-bootstrap.ts:63,94` | webhook sub registration at startup |

### WSG frontend → LVS (browser-direct via `VITE_VIDEO_ENDPOINT`)

| Endpoint | Method | File | Notes |
|---|---|---|---|
| `/api/channels/:arn/ready` | GET | `lvs-port/gatewayApi.ts:163` | green-room readiness probe; no auth required |
| `/api/channels` | GET | `lvs-port/gatewayApi.ts:175` | list channels for cosmetic metadata; no auth required |
| `/api/channels/:arn/ws` | WS | lvs-client `discovery.js` | stage-WS discovery; auth via participant JWT `?token=` |
| `/api/channels/:arn/whip` | POST | lvs-client `whip.js` | WHIP publisher SDP offer |
| `PATCH /api/channels/:arn/producers/:pid/state` | PATCH | lvs-client `client.js` | mute/unmute producer state |
| `/api/channels/:arn/whep` | POST | lvs-client `whep.js` | WHEP subscriber SDP offer |
| `DELETE /api/channels/:arn/whip/:transportId` | DELETE | lvs-client `whip.js` | unpublish |
| `DELETE /api/channels/:arn/whep/:transportId` | DELETE | lvs-client `whep.js` | unsubscribe |

### WSG e2e test harness → LVS (via `LVS_URL`, default `localhost:3901`)

| Endpoint | Method | File | Notes |
|---|---|---|---|
| `/api/whip?channelArn=` | POST | `quota-counters.spec.ts:58` | SDP-less publish slot open (fragile: uses query-param ARN not path-param) |
| `/api/whep?channelArn=` | POST | `quota-counters.spec.ts:73` | SDP-less subscriber slot |
| `DELETE /api/whip/:transportId` | DELETE | `quota-counters.spec.ts:91` | cleanup |
| `DELETE /api/whep/:transportId` | DELETE | `quota-counters.spec.ts:95` | cleanup |

---

## 2. Event-Catalog / Stage-WS Contract

### Stage-WS wire events (`/api/channels/:arn/ws`, consumed by lvs-client `discovery.js`)

Documented in `src/ws/stageWsServer.js` header and `src/event-declarations.js`. The lvs-client `discovery.js` dispatches on `msg.type`:

| Wire type | Dispatched SDK event | Documented? |
|---|---|---|
| `producer.added` | internal: triggers WHEP for new participant | Yes (event-declarations.js) |
| `producer.removed` | internal: closes WHEP | Yes |
| `participant.left` | internal: removes participant | Partially (stageWsServer.js header only) |
| `producer.state-changed` | `producerStateChanged` on LvsClient | No schema in event-declarations (signal bus only) |
| `recording.state.changed` | `recordingStateChanged` on LvsClient | Yes (event-declarations.js, schema: `{isRecording, recordingId?, startedAt?}`) |
| `member.owner.changed` | internal: sets `isOwner` on SessionMember | NOT in event-declarations.js |

**Gap:** `member.owner.changed` is emitted in `stageWsServer.js:470` and consumed by lvs-client `client.js:406` but has no declaration in `event-declarations.js`. Any consumer (e.g. a future native WSG stage-WS listener) won't find it in catalog discovery.

### Webhook events (LVS → PA, `POST /hooks/lvs/recording`)

PA `lvsWebhooks.ts:7-8` expects two event types:

| Event type | Required fields | Optional / new fields |
|---|---|---|
| `recording.started` | `recordingId`, `startedAt`, `destination` | — |
| `recording.completed` | `recordingId`, `segments[]`, `totalSize`, `durationMs`, `destination` | `thumbnailUrl`, `composedUrl`, `tracks[]`, `recordingProfile`, `profileVersion`, `composePerPeer`, `transcribe` |

PA normalizes two envelope shapes: EventBridge (`detail.event_name`) and bare (`payload.type`). The logic at `lvsWebhooks.ts:313-318` is order-sensitive; adding a third envelope shape in LVS would be silently ignored.

---

## 3. Env Vars Consumers Expect LVS to Expose

### platform-api (server-to-server)

| Var | Purpose | Risk if changed |
|---|---|---|
| `VIDEO_API_URL` | LVS base URL for all API calls | Central; changing the path prefix `/api` breaks all six call sites |
| `VIDEO_PUBLIC_URL` | Browser-reachable LVS URL; used to construct `composedUrl` / `playlistUrl` returned to FE | URL format change = broken `<video src>` on recordings page |
| `VIDEO_ADMIN_TOKEN` | Admin Bearer token used for participant reap and playback-token mint | Token rename or value change = 401 on reap (ICE-consent fallback, ~30s black-screen) |
| `LVS_WEBHOOK_SECRET` | HMAC verification secret for incoming webhooks | Mismatch with LVS `WEBHOOK_HMAC_SECRET` = recordings silently drop |
| `LVS_WEBHOOK_BOOTSTRAP_URL` | Where LVS should POST recording events back to PA | If unset, recording.completed never reaches DDB → recordings page empty |
| `LVS_ADMIN_TOKEN` / `VIDEO_ADMIN_TOKEN` | Auth for `/api/event-subscriptions` at bootstrap | Fallback to `'admin'` (hardcoded) if unset |

### WSG frontend (browser env)

| Var | Purpose | Risk |
|---|---|---|
| `VITE_VIDEO_ENDPOINT` | LVS base URL for browser-direct WHIP/WHEP/WS | Hardcoded fallback to `http://localhost:3901`; prod misconfiguration = silent ICE failure |

### LVS itself (affects CORS expose, which breaks cross-origin lvs-client)

| Var | Purpose | Risk |
|---|---|---|
| `LVS_BROWSER_URL` | Pod's externally reachable URL stamped into cluster membership; used by WHEP 307 redirects | Wrong value = browser follows 307 to unreachable host |
| `LVS_BROWSER_ICE_TCP` | ICE TCP candidate address advertised to browser | Missing = no TCP ICE fallback |

---

## 4. JWT Issuer/Audience Contract

### Cognito JWT (PA → LVS on `/api/sessions/*`)

LVS `src/middleware/cognito-auth.js` validates RS256 Bearer tokens with:
- Issuer: `https://cognito-idp.${COGNITO_REGION}.amazonaws.com/${COGNITO_USER_POOL_ID}`
- Audience: only checked when `COGNITO_CLIENT_ID` is set
- Claims attached: `req.cognitoSub = payload.sub`, `req.cognitoClaims = payload`

PA forwards the caller's `Authorization: Bearer <cognito-token>` header verbatim to LVS. **No PA-issued token** ever reaches LVS on the session lifecycle routes. If the Cognito pool ID or region changes in `COGNITO_USER_POOL_ID`, both PA (where it issues tokens) and LVS (where it validates them) must be updated simultaneously — they share no runtime discovery mechanism.

### LVS participant JWT (LVS → WSG FE / PA FE)

Minted by `src/auth/participantTokens.js` with RS256 (keypair at `JWT_KEY_DIR`). Claims:
- `arn` — channel ARN (WHIP/WHEP/stage-WS gate checks this)
- `role` — `publisher` | `subscriber`
- `participantId` — per-call transport ID
- `sub` — `userId` (Wave 5; Cognito sub)
- `mid` — `memberId` (Wave 5; `uuidv5(arn#userId)`)

The `mid` claim enables `LvsClient.memberId` and `SessionMember.memberId`. **Tokens minted before Wave 5** (i.e., any token without `mid`) cause `memberId: null` in all SDK consumers. No consumer currently hard-requires `mid !== null`, but the cross-tab dedup and isOwner logic degrades silently without it.

Fallback: `LVS_JWT_HS256_ALLOWED=true` (default) accepts HS256 tokens from older callers. The metric `lvs_auth_hs256_acceptance_total` counts these. If LVS sets this flag to `false` before every consumer has migrated to RS256/JWKS, all in-flight sessions with old-format tokens are immediately rejected mid-call.

---

## 5. Recording Playback URL Shape

`POST /api/recordings/:id/playback-token` (PA route, consumed by WSG `RecordingsPage.tsx:133`):

```
Response: {
  token: string,        // playback JWT or '' for public channels
  expiresAt: string,    // ISO datetime or ''
  playlistUrl: string,  // = composedUrl (kept for back-compat alias)
  composedUrl: string,  // VIDEO_PUBLIC_URL + /api/channels/:arn/recordings/:id/segments/:filename
}
```

WSG `RecordingsPage.tsx:290` reads `selected.composedUrl ?? playback?.playlistUrl ?? null`. The `composedUrl` field on the PA DDB row is populated only after the `recording.completed` webhook delivers it. If the webhook delivery fails (HMAC mismatch, network, bootstrap skip), `composedUrl` is `undefined` in the DDB row and the FE falls back to `playlistUrl` — which is set to the same `composedUrl` value at the PA route level. Both will be empty, and the player renders nothing.

`GET /api/recordings/share/:token/playback` (PA unauthed share link) returns only `{playlistUrl, expiresAt}` — no `composedUrl` field. The share-link code path (`lvsWebhooks.ts:313`) constructs a DVR HLS playlist URL (`/dvr/playlist.m3u8`) rather than the MP4 segment URL. If WSG adds a "copy link" button for non-owner viewers, they'll hit this endpoint and get a different URL shape than the authed user.

---

## 6. lvs-client SDK Version Pinning

WSG `frontend/package.json:19`:
```json
"@connorhoehn/lvs-client": "file:../../live-video-streaming/packages/lvs-client"
```

Also pins `@connorhoehn/lvs-react` via the same `file:` path. The `package-lock.json` records version `0.4.2` (current) and `0.4.2` respectively. This is a live symlink to the monorepo sibling — WSG always gets whatever is in `packages/lvs-client/src` on the developer's disk.

**Risk:** `file:` pins mean that any breaking change committed to `packages/lvs-client/src/` takes effect for WSG on the next `npm install` or Vite HMR cycle, with no semver gate. The CHANGELOG shows three potentially breaking changes since 0.1.0:

- **0.2.0**: Added `getAuthToken` option. Non-breaking (optional field with backward-compat default).
- **0.3.0**: `UseLVSHangoutResult.members` (new) replaced legacy `participants` (still present in `HangoutParticipant` type). HangoutRoom.tsx uses `hangout.members` — if the field name had been a rename instead of an addition, the overlay would silently show 0 members.
- **0.4.1**: `LvsTrack` now extends `TypedEmitter`. Non-breaking at the type level, but any WSG code that checked `track instanceof EventEmitter` would break (no such code found).

The `lvs-react` package (`0.5.0`) is not published to npm — it only exists as a `file:` path. There is **no published artifact** to pin against. When LVS ships and platform-api or a future consumer needs to install without the monorepo on disk, the `file:` pin breaks the install. `lvs-client` at least documents a `publishConfig` for GitHub Packages in its `package.json`; `lvs-react` does not appear to have done the same (not verified from here).

---

## 7. HangoutOverlay vs New APIs (Memory Note `gateway_hangout_overlay_shape`)

The memory note flags HangoutOverlay as 1566 LOC with complex ring/invite/decline orchestration making "one commit swap" dishonest framing.

Current state (from code):
- `HangoutOverlay.tsx` consumes `useLVSHangout` from `@connorhoehn/lvs-react` via `lvs-port/HangoutRoom.tsx`, which is the ported LVS component.
- `HangoutOverlay.tsx:962` calls `useRecordingState({sessionId, lobbyName})` which **polls** `platform-api /api/video/sessions/:id/recording` every 5 seconds. The CLAUDE.md constitution says the WS-push `recording.state.changed` is shipped on the LVS side, but the gateway hasn't migrated off the poll. The comment in `HangoutOverlay.tsx:1270-1271` acknowledges this: "future iteration replaces the poll with a WS-pushed recording-state envelope routed..."
- `connectionState` values the overlay branches on: `'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed'`. These exactly match `HangoutConnectionState` in `lvs-react/index.d.ts`. If LVS ships a new state (e.g., `'draining'`) the overlay falls through to the default branch silently.
- `JoinHangoutResult.websocketUrl` is declared optional in `gatewayApi.ts:39`. LVS `sessions/index.js:246` derives it from `channel.ingestEndpoint` via regex: `.replace(/^http/, 'ws').replace(/\/whip$/, '')`. If `ingestEndpoint` format changes (e.g., stops ending in `/whip`), `websocketUrl` becomes a malformed ws:// URL and stage-WS connect fails — black-screen with no error surfaced to the user.

---

## Top-3 Drifts That Could Break a Consumer

### Drift 1: HMAC secret name mismatch (recording pipeline breakage)

**LVS** signs webhooks with `process.env.WEBHOOK_HMAC_SECRET` (`src/services/webhookDispatcher.js:203`).  
**PA** verifies with `process.env.LVS_WEBHOOK_SECRET` (`src/routes/lvsWebhooks.ts:102`).

These are **different environment variable names**. They work today only because both are set to the same value in the deployment manifests by convention. If an operator provisions LVS from a fresh manifest template that uses the LVS-side name, or if PA's env is rotated using the PA-side name, the HMAC check fails silently (HTTP 401 returned, recording webhook dropped, DDB never updated). The failure mode is: user hits the recordings page and sees an empty list even though `ffmpeg` captured the video on disk.

There is no alert today for `recording.completed` HMAC verification failures beyond the `[lvs-webhook] HMAC verification failed` log line and the `recordDelivery` in-memory ring buffer.

**Who breaks:** PA can't see recordings; they live on the LVS pod's disk until `RecordingGc` sweeps them.

### Drift 2: `websocketUrl` derivation from ingestEndpoint (black-screen on stage-WS)

LVS `src/api/sessions/index.js:246-248`:
```js
const websocketUrl = channel.ingestEndpoint
  ? channel.ingestEndpoint.replace(/^http/, 'ws').replace(/\/whip$/, '')
  : null;
```

This is a regex transform, not a canonical URL. If LVS changes the ingestEndpoint format (e.g. normalizes to omit the `/whip` suffix, or adds a cluster-prefix path component), the resulting WS URL is wrong. lvs-client `StageDiscovery` then connects to a non-existent WebSocket endpoint. Because StageDiscovery auto-reconnects silently, the FE gets stuck in `connectionState: 'connecting'` indefinitely — no producer-added events arrive, no remote video tracks are subscribed. The overlay shows a spinner with no error.

WSG `gatewayApi.ts` drops the `websocketUrl` from the join response (`return { token: data.token, participantId: data.participantId }` — line 116), so the lvs-react SDK derives the stage WS URL from the token's `arn` claim + `LVSProvider.baseUrl` instead. **This means the regression is already latent but currently masked** — the lvs-react SDK does NOT use `websocketUrl` from the join response at all. The gatewayApi.ts type declares it optional and never uses it. The risk is that a future direct consumer of the sessions API (not via platform-api+lvs-react) would regress.

**Who breaks:** Any future consumer that reads `websocketUrl` from `POST /api/sessions/:arn/join` and uses it directly for stage-WS, without going through lvs-client's `StageDiscovery`.

### Drift 3: `VIDEO_PUBLIC_URL` / recording segment URL format (broken playback)

PA `routes/recordings.ts:217` constructs the composed MP4 URL as:
```
${VIDEO_PUBLIC_URL}/api/channels/${arn}/recordings/${recordingId}/segments/${playbackFilename}
```

This URL is stored in the DDB `composedUrl` column **at webhook-receive time** (not at playback-token-request time). If `VIDEO_PUBLIC_URL` changes value (e.g., cluster moves to a new hostname, or the path prefix changes), all existing DDB rows have stale URLs baked in. The WSG `RecordingsPage` would serve broken `<video src>` URLs for historical recordings without any indication something is wrong.

There is no URL-normalization or re-resolution at playback time — it's a read-through of the stored string.

**Who breaks:** WSG users watching any recording captured before the URL change.

---

## Top-3 Docs LVS Should Write

### Doc 1: LVS Webhook Contract (`docs/WEBHOOK-CONTRACT.md`)

Should specify:
- Envelope shape (bare format only, EventBridge compat is PA-internal)
- Complete `recording.completed` field set with types, required vs optional, and the lifecycle of `composedUrl` (only present when compose succeeded)
- HMAC signing: secret env var name = `WEBHOOK_HMAC_SECRET`, header name = `X-LVS-Signature`, format = `sha256=<hex>`, timestamp header = `X-Webhook-Timestamp`
- Retry behavior (current: 3 retries, linear backoff)
- Bootstrap endpoint (`POST /api/event-subscriptions`) auth requirements

This prevents the secret-name drift and makes it obvious if anyone adds a new field.

### Doc 2: Sessions API Contract (`docs/SESSIONS-API.md`)

Should specify:
- Full request/response shapes for all five `/api/sessions/*` routes
- The `findOrCreate` race semantic (LOBBY_TAKEN 409 + retry with `findOrCreate=true`)
- Auth model: Cognito Bearer forwarded from caller; LVS validates against `COGNITO_USER_POOL_ID`
- The `websocketUrl` field in join response: derivation logic, whether consumers should use it or derive from token claims
- The `recordingConfiguration.recordingProfile` enum values and the one-release legacy `transcribe` boolean window

### Doc 3: Stage-WS Event Schema (`docs/STAGE-WS-EVENTS.md`)

Should specify all event types on `/api/channels/:arn/ws`:
- `producer.added`, `producer.removed`, `participant.left` (already in stageWsServer.js header)
- `producer.state-changed` (missing from event-declarations.js; only in discovery.js + stubs)
- `recording.state.changed` (in event-declarations.js but the full `data` envelope not described)
- `member.owner.changed` (completely undocumented outside source code)
- The `subscribe-channel` handshake frame, `lastEventId` replay behavior, and gap-replay limitations (cross-pod failover = no replay)

This matters because lvs-client `StageDiscovery` is the only current consumer, but any future service-to-service consumer (e.g., a presence aggregator, a recording-state push relay) would need this to not reinvent the protocol.
