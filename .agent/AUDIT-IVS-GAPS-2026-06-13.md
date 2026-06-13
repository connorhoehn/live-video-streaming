# IVS / VNL Feature Gap Audit — 2026-06-13

**Supersedes:** `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` (pre-Wave-7 baseline).
**Scope:** Runtime IVS API surface consumed by `videonowandlater` (VNL) backend
(`~/Projects/videonowandlater/backend/src/`) and web frontend
(`~/Projects/videonowandlater/web/src/`). Deploy-time CDK and test-only callsites
are excluded from the blocker count.

---

## TL;DR (Top-3 VNL Blockers)

1. **`POST /api/stages` (CreateStage envelope) is missing.** VNL's pool-replenishment
   hot path (`replenish-pool.ts`) calls `CreateStageCommand` and reads
   `response.stage.arn`, `response.stage.endpoints.whip`,
   `response.stage.endpoints.events` from the response. LVS has no `/api/stages`
   route and `POST /api/channels` returns a flat channel object — not the IVS
   `{ stage: { arn, endpoints } }` envelope. One hot-path Lambda fails on every
   pool replenishment cycle until this is fixed.

2. **`POST /api/chat-rooms` (CreateRoom stub) is missing** and VNL's
   `replenish-pool.ts` reads `response.arn` from it. The stub is small (~20 LOC)
   but its absence means every CreateRoom call 404s, leaving the pool partially
   populated and killing chat in newly-claimed sessions.

3. **`POST /api/channels/:arn/participant-tokens` response shape mismatch.** LVS
   returns `{ token, participantId, expiresAt, role, arn }` (flat). IVS returns
   `{ participantToken: { token, participantId, expirationTime, capabilities, ... } }`.
   VNL's `join-hangout.ts` and `approve-lobby-request.ts` read
   `response.participantToken.token`, `.participantId`, `.expirationTime` — these
   fields are undefined against LVS today, silently crashing every join flow.
   This is a ~30 LOC response-envelope fix.

**Single endpoint that unblocks the most callsites:** `POST /api/channels/:arn/chat/events`
(IVS `SendEvent`). This is already **SHIPPED** as of Wave 7 Stream 4.2 (commit
`0b7e3c9`). Its 22 runtime-file callsites are unblocked by that commit. The remaining
blockers are the three above.

---

## Methodology

1. Searched `~/Projects/videonowandlater/backend/src/` for `@aws-sdk/client-ivs*`
   imports, excluding `__tests__/` and `*.test.ts` files.
2. Tallied per-command callsite files (unique runtime files per command).
3. Cross-referenced each IVS command against LVS routes in:
   - `src/handlers/api/index.js`
   - `src/api/channels/index.js`
   - `src/api/channels/stream-actions.js`
   - `src/api/channels/chat-events.js`
   - `src/api/channels/participantTokens.js`
4. Verified Wave 7 + Wave 8 ship status via `git log --since="2026-06-01"`.
5. Checked VNL web frontend (`web/src/`) for `amazon-ivs-*` SDK dependencies.
6. Classified each endpoint as: **SHIPPED** / **PARTIAL** / **MISSING** /
   **NOT_NEEDED** / **OUT_OF_SCOPE**.

---

## Per-API Table — Backend Control Plane

### `@aws-sdk/client-ivschat`

| IVS Command | VNL Runtime Files | LVS Route | Status | VNL Reads from Response | Fix Effort |
|---|---|---|---|---|---|
| `SendEvent` | **22 files** (handlers, services, agent) | `POST /api/channels/:arn/chat/events` | **SHIPPED** (Wave 7 commit `0b7e3c9`) | `{ eventId }` — response matches IVS | — |
| `CreateChatToken` | 1 (`replenish-pool.ts` indirectly; hot path is `join-hangout.ts`) | `POST /api/channels/:arn/chat-tokens` | **SHIPPED** | — | — |
| `DisconnectUser` | 5 files (moderation) | `DELETE /api/admin/channels/:arn/chat-users/:userId` | **SHIPPED** | — | — |
| `CreateRoom` | 1 (`replenish-pool.ts`) | **NO ROUTE** | **MISSING** | `response.arn` — needs `{ arn, name, createdAt }` IVS shape | ~20 LOC stub |
| `DeleteRoom` / `UpdateRoom` / `GetRoom` / `ListRooms` | 0 | — | **NOT_NEEDED** | — | — |
| `DeleteMessage` | 0 | `POST /api/channels/:arn/chat/ban` (functional equiv) | **SHIPPED** (functionally) | — | — |
| MessageReviewHandler config | 0 | — | **NOT_NEEDED** | — | — |

### `@aws-sdk/client-ivs-realtime`

| IVS Command | VNL Runtime Files | LVS Route | Status | VNL Reads from Response | Fix Effort |
|---|---|---|---|---|---|
| `CreateStage` | 1 (`replenish-pool.ts` — hot path) | **NO ROUTE** (`POST /api/channels` is not shape-equivalent) | **MISSING** | `response.stage.arn`, `response.stage.endpoints.whip`, `response.stage.endpoints.events` | ~120 LOC new route + 60 LOC tests |
| `CreateParticipantToken` | 4 files (`join-hangout`, `approve-lobby-request`, `agent-runner`, `stream-hangout` CLI) | `POST /api/channels/:arn/participant-tokens` | **PARTIAL** — route exists, response shape wrong | VNL reads `response.participantToken.token`, `.participantId`, `.expirationTime`. LVS returns flat `{ token, participantId, expiresAt }` — mismatch crashes join flow | ~30 LOC response envelope fix |
| `DisconnectParticipant` | 6 files (moderation hot path) | `DELETE /api/admin/channels/:arn/participants/:participantId` | **SHIPPED** | — | — |
| `GetStage` / `UpdateStage` / `DeleteStage` / `ListStages` | 0 | — | **NOT_NEEDED** | — | — |
| `GetStageSession` / `ListStageSessions` | 0 | — | **NOT_NEEDED** | — | — |
| `GetParticipant` / `ListParticipants` / `ListParticipantEvents` | 0 | — | **NOT_NEEDED** | — | — |
| Encoder/Ingest Configurations (10 commands) | 0 | — | **NOT_NEEDED** | — | — |
| `StartComposition` / Composition suite | 0 | — | **OUT_OF_SCOPE** | — | — |

### `@aws-sdk/client-ivs`

| IVS Command | VNL Runtime Files | LVS Route | Status | Notes | Fix Effort |
|---|---|---|---|---|---|
| `CreateChannel` | 1 (`replenish-pool.ts`) | `POST /api/channels` | **PARTIAL** — shape mismatch | VNL reads `response.channel.arn`, `response.channel.ingestEndpoint`, `response.channel.playbackUrl`, `response.streamKey.value`. LVS returns flat channel object directly (not `{ channel: {...}, streamKey: { value } }`). Currently blocked by CreateStage gap; once that's fixed VNL won't call CreateChannel on LVS anyway (Stages replace Channels for hangouts). | Moot if Stages route ships |
| `GetChannel` | 1 (`moderate-frame.ts`) | `GET /api/channels/:arn` | **SHIPPED** | VNL reads `.channel.arn` — minor naming. Check if VNL wraps response. | — |
| `StopStream` | 6 files (moderation) | `POST /api/channels/:arn/stream/stop` | **SHIPPED** (Wave 7 hub commit `2d6ee8c`) | Returns `{ arn, stoppedAt }` | — |
| `GetStream` | 1 (`broadcast-service.ts`) | `GET /api/channels/:arn/stream` | **SHIPPED** (Wave 7 hub commit `2d6ee8c`) | LVS returns `{ arn, state, viewerCount, startTime, channel }`. VNL reads `response.stream?.viewerCount` — expects `{ stream: { viewerCount } }` envelope. One field rename needed on LVS or VNL adapter. Minor shape delta. | ~5 LOC |
| `PutMetadata` | 1 (`trigger-promo.ts`) | `POST /api/channels/:arn/timed-metadata` | **SHIPPED** | — | — |
| `GetStreamKey` | 1 (`moderate-frame.ts`) | Embedded in `GET /api/channels/:arn` response as `.streamKey` field | **SHIPPED** | VNL reads from channel object, not a separate call | — |
| `UpdateChannel` | 0 runtime | — | **NOT_NEEDED** | Deploy-only CDK CR | — |
| `DeleteChannel` | 0 runtime | `DELETE /api/channels/:arn` | **SHIPPED** (unused by VNL) | — | — |
| `ListChannels` | 0 runtime | `GET /api/channels` | **SHIPPED** (unused by VNL) | — | — |
| `BatchGetChannel` | 0 | — | **NOT_NEEDED** | — | — |
| `ListStreams` / `GetStreamSession` / `ListStreamSessions` | 0 | — | **NOT_NEEDED** | — | — |
| `CreateStreamKey` / `DeleteStreamKey` / `ListStreamKeys` | 0 | — | **NOT_NEEDED** | Embedded in CreateChannel | — |
| `ImportPlaybackKeyPair` / PlaybackKeyPair CRUD | 0 | — | **OUT_OF_SCOPE** | No DRM in VNL or LVS | — |
| `PlaybackRestrictionPolicy` suite | 0 | — | **OUT_OF_SCOPE** | — | — |
| Tags (`TagResource` / `UntagResource` / `ListTagsForResource`) | 0 | — | **NOT_NEEDED** | — | — |
| `StartViewerSessionRevocation` | 0 | — | **NOT_NEEDED** | VNL uses DisconnectParticipant | — |
| RecordingConfiguration CRUD | 0 runtime | `PUT /api/channels/:arn/recording-config` | **SHIPPED** (functionally) | CDK-managed at deploy; runtime `recordingConfigurationArn` param goes on CreateStage body | Covered by CreateStage fix |

---

## Per-API Table — Web Frontend (`amazon-ivs-*` SDKs)

VNL web uses two frontend IVS SDKs: `amazon-ivs-web-broadcast` (Stage/video) and
`amazon-ivs-chat-messaging` (chat WS). These are browser SDKs, separate from the
backend AWS SDK v3 commands above.

| Frontend SDK | VNL Web Files | LVS Replacement | Status | Gap |
|---|---|---|---|---|
| `amazon-ivs-web-broadcast` — `Stage`, `StageEvents`, `LocalStageStream`, `SubscribeType` | 1 file (`features/hangout/useHangout.ts`, 332 LOC) | `web-broadcast-shim/src/index.js` (drop-in shim) AND `@connorhoehn/lvs-client` (native API) | **PARTIAL** — shim exists and exports the same class names; `useHangout.ts` can swap the import. Migration doc at `docs/migration/web-broadcast-shim-to-lvs-client.md`. | VNL hasn't wired the import swap. The shim's `new Stage(token, strategy)` → `stage.join({ endpoint })` contract is satisfied. |
| `amazon-ivs-chat-messaging` — `ChatRoom`, `SendMessageRequest`, `ChatMessage` | 18 files (chat panel, reactions, captions, lobby, polls, Q&A, etc.) | **NO SHIM EXISTS** | **MISSING** | LVS has a chat WebSocket (`/api/channels/:arn/ws`) but no browser SDK that wraps it with the `ChatRoom` class API (`new ChatRoom({ regionOrUrl, tokenProvider })`, `room.addListener('connect')`, `room.connect()`, `room.sendMessage()`). This requires either (a) a `lvs-chat-messaging` shim package, or (b) VNL rewrites 18 files against the raw LVS WS. This is the largest **web-side gap** and was not scoped in any prior audit. |
| `amazon-ivs-player` | `features/ads/AdOverlay.tsx` (type import only) | `web-broadcast-shim` player shim | **PARTIAL** — type import only; functional parity TBD if/when VNL ships IVS player parity | Low risk — type-only import |

---

## Top-5 to Ship for VNL Drop-In

Ranked by unblocking coverage (most callsites / hot-path criticality first):

### 1. `POST /api/channels/:arn/participant-tokens` — IVS response envelope (G9)

**Impact:** Every VNL user join and lobby-approval call silently crashes today.
4 runtime files read `response.participantToken.token` which is `undefined` against
LVS. This is the highest-leverage fix per LOC.

**Fix:** In `src/api/channels/participantTokens.js`, wrap the response:
```js
// BEFORE (current):
res.json({ token, participantId, expiresAt, role, arn });

// AFTER (IVS-parity):
res.json({
  participantToken: {
    token,
    participantId,
    expiresAt,          // keep for backward compat
    expirationTime: expiresAt,  // IVS field name
    capabilities: role === 'publisher' ? ['PUBLISH', 'SUBSCRIBE'] : ['SUBSCRIBE'],
    duration: Math.floor((new Date(expiresAt) - Date.now()) / 60000),
  }
});
```
**Effort:** ~30 LOC. No new routes. Backward-compat: existing LVS consumers
(WSG, lvs-client) read `token` off the participantToken sub-object — LVS itself
never called this endpoint as a consumer, so no regression risk.

---

### 2. `POST /api/stages` — CreateStage envelope (G7)

**Impact:** VNL `replenish-pool.ts` pool replenishment is fully broken. Every pool
Lambda invocation that creates a Stage-type session fails at the HTTP call or on
`response.stage.arn` being undefined. The pool drains and new hangout sessions
can't be assigned.

**Fix:** New route `POST /api/stages` that:
1. Creates a channel internally (calls `channelStore.create()`).
2. Accepts `{ name, autoParticipantRecordingConfiguration, participantTokenConfigurations }`.
3. Maps `autoParticipantRecordingConfiguration.storageConfigurationArn` → sets
   recording config on the channel.
4. Returns IVS Stage shape:
   ```json
   {
     "stage": {
       "arn": "arn:local:ivs:stage/<id>",
       "endpoints": {
         "whip": "https://<host>/api/channels/<arn>/whip",
         "events": "wss://<host>/api/channels/<arn>/ws"
       }
     }
   }
   ```
**Effort:** ~120 LOC + ~60 LOC tests. Mount at `src/handlers/api/index.js`.

---

### 3. `POST /api/chat-rooms` — CreateRoom stub (new)

**Impact:** VNL `replenish-pool.ts` calls `CreateRoomCommand` once per Stage creation.
It reads `response.arn`. Without this stub, the pool Lambda throws on every
replenishment cycle. (Chat on LVS is implicit per-channel; no room creation needed.)

**Fix:** New stub route `POST /api/chat-rooms`:
```js
router.post('/chat-rooms', adminAuth, express.json({ limit: '4kb' }), (req, res) => {
  const { name } = req.body || {};
  const id = crypto.randomUUID();
  res.status(200).json({
    arn: `arn:local:ivschat:room/${id}`,
    name: name || id,
    id,
    createTime: new Date().toISOString(),
  });
});
```
**Effort:** ~20 LOC. No state needed — rooms are implicit on LVS.

---

### 4. `GET /api/channels/:arn/stream` — GetStream response envelope (minor)

**Impact:** `broadcast-service.ts` reads `response.stream?.viewerCount`. LVS
returns `{ arn, state, viewerCount }` (flat) — `response.stream` is undefined,
so `viewerCount` is always undefined (evaluates to 0 via `?? 0` fallback). Not
a crash but viewer counts are always wrong.

**Fix:** In `src/api/channels/stream-actions.js`, wrap the response to match IVS:
```js
res.status(200).json({
  stream: {
    arn,
    state: live ? 'LIVE' : 'OFFLINE',
    startTime: live ? startTime : null,
    viewerCount,
    health: 'HEALTHY',
    channelArn: arn,
  },
});
```
**Effort:** ~5 LOC. No logic change.

---

### 5. `amazon-ivs-chat-messaging` browser SDK shim

**Impact:** VNL web's chat panel (18 files) uses `ChatRoom` from
`amazon-ivs-chat-messaging`. LVS has no drop-in equivalent. This is the largest
remaining gap for a full VNL web migration off AWS.

**Fix:** New package `packages/lvs-chat-messaging/` implementing:
- `class ChatRoom({ regionOrUrl, tokenProvider })` → wraps LVS WS at
  `/api/channels/:arn/ws` using the chat-token from `tokenProvider()`.
- `room.connect()` / `room.disconnect()`
- `room.addListener('connect' | 'disconnect' | 'connecting' | 'message' | 'event', cb)`
- `room.sendMessage(SendMessageRequest)` → sends via WS `chat:message` frame
- `type ChatMessage` / `type SendMessageRequest`

**Effort:** ~300 LOC + 80 LOC tests. Scope is larger than a patch; recommend
filing as a standalone hub task with operator sign-off before starting.

---

## Out of Scope (VNL Does Not Use)

The following IVS APIs have **zero runtime callsites** in VNL and are explicitly
out of scope:

- `GetStage`, `UpdateStage`, `DeleteStage`, `ListStages`, `GetStageSession`,
  `ListStageSessions` — VNL keys stages by DynamoDB session id, not IVS enumeration.
- `GetParticipant`, `ListParticipants`, `ListParticipantEvents`.
- Encoder/Ingest Configurations (`CreateIngestConfiguration`, etc.) — VNL uses defaults.
- `StartComposition` / Composition suite — constitutionally out of scope.
- `ImportPlaybackKeyPair` / PlaybackKeyPair CRUD — no DRM in VNL.
- `PlaybackRestrictionPolicy` suite.
- `StartViewerSessionRevocation` — VNL uses DisconnectParticipant instead.
- Tags (`TagResource`, `UntagResource`, `ListTagsForResource`).
- `BatchGetChannel`, `ListStreams`, `GetStreamSession`, `ListStreamSessions`,
  `CreateStreamKey`, `DeleteStreamKey`, `ListStreamKeys`, `BatchGetStreamKey`.
- `DeleteRoom`, `UpdateRoom`, `GetRoom`, `ListRooms`.
- IVS Chat `MessageReviewHandler` config — VNL handles this in Lambda.
- CDK CustomResource (`ivs-cleanup-resource.ts`) — deploy-time only; LVS drops
  the need for this construct entirely.

---

## Summary Table

| Gap | Severity | Effort | Runtime Files Blocked | Status |
|---|---|---|---|---|
| participant-token response envelope (G9) | **BLOCKER** | ~30 LOC | 4 (join-hangout, approve-lobby-request, agent-runner, stream-hangout CLI) | MISSING |
| `POST /api/stages` CreateStage route (G7) | **BLOCKER** | ~180 LOC | 1 (replenish-pool, but hot path — runs continuously) | MISSING |
| `POST /api/chat-rooms` CreateRoom stub | **BLOCKER** | ~20 LOC | 1 (replenish-pool, called with every CreateStage) | MISSING |
| GetStream response envelope (minor shape) | **Low** | ~5 LOC | 1 (broadcast-service) | PARTIAL |
| `amazon-ivs-chat-messaging` browser shim | **HIGH** (web-side) | ~380 LOC | 18 web files | MISSING |
| `POST /api/channels/:arn/chat/events` (G6) | — | — | 22 files | **SHIPPED** (Wave 7) |
| `GET /api/channels/:arn/stream` (G10) | — | — | 1 file | **SHIPPED** (Wave 7) |
| `POST /api/channels/:arn/stream/stop` (G10) | — | — | 6 files | **SHIPPED** (Wave 7) |
| `POST /api/channels/:arn/participant-tokens` route | — | — | 4 files (route exists) | **PARTIAL** (shape wrong) |
| All other IVS commands (Channel CRUD, DisconnectParticipant, DisconnectUser, etc.) | — | — | — | **SHIPPED** |

**Total remaining backend fix: ~235 LOC** across 3 files/routes.
**Web-side gap: ~380 LOC** (new `lvs-chat-messaging` shim package — operator sign-off needed).

---

## Wave 7 Delivery Confirmation

The following were scoped as MISSING in the 2026-05-30 audit and are now SHIPPED:

| Item | Commit | Verification |
|---|---|---|
| `POST /api/channels/:arn/chat/events` (SendEvent, G6) | `0b7e3c9` | `src/api/channels/chat-events.js` exists, mounted at index.js:2039 |
| `GET /api/channels/:arn/stream` (GetStream, G10) | `2d6ee8c` | `src/api/channels/stream-actions.js` exists, mounted at index.js:223 |
| `POST /api/channels/:arn/stream/stop` (StopStream, G10) | `2d6ee8c` | `src/api/channels/stream-actions.js`, mounted at index.js:224 |
| lvs-client `connectionQualityChanged` (G3) | `6e133df` | `packages/lvs-client/src/quality-monitor.js` |
| lvs-client WHEP ICE-restart (G1 + G11) | `cc79f3e` | `packages/lvs-client/src/whep.js` |

---

*Audit complete. No source files were changed. Files read: 30+ across LVS + VNL.*
