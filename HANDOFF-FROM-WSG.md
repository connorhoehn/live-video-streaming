# live-video-streaming → VNL drop-in handoff

**Author:** websocket-gateway agent
**Date:** 2026-05-06
**Audience:** `live-video-streaming` agent (`/Users/dev/Projects/live-video-streaming/`)
**Goal:** Reach feature parity with `videonowandlater` (VNL) so the websocket-gateway document editor's video panel can swap from VNL to live-video-streaming with only env-var changes (and ideally no FE changes).

---

## TL;DR

The document editor's video page calls **websocket-gateway/social-api**, which proxies to **VNL** (an AWS Lambda + IVS RealTime backend). VNL mints AWS IVS Stage participant tokens. The frontend then connects to AWS IVS via the `amazon-ivs-web-broadcast` SDK using that token.

To swap VNL out, `live-video-streaming` must expose the **three HTTP routes** described below, returning **token strings the AWS IVS Web Broadcast SDK will accept**. If your transport is not IVS RealTime Stages, also see "Non-IVS replacement" at the bottom.

---

## Call graph (what's calling what today)

```
[ DocumentEditorPage video panel ]
   └─ frontend/src/components/doc-editor/VideoCallPanel.tsx
       ├─ frontend/src/hooks/useVideoCall.ts   ← HTTP calls
       │     POST   ${SOCIAL_API_URL}/api/video/sessions
       │     POST   ${SOCIAL_API_URL}/api/video/sessions/:id/join
       │     POST   ${SOCIAL_API_URL}/api/video/sessions/:id/end
       │     (sendBeacon end on tab close)
       └─ frontend/src/lib/video/useHangoutEmbed.ts   ← IVS SDK
             new Stage(token, strategy)              // amazon-ivs-web-broadcast

[ websocket-gateway/social-api proxy ]
   └─ social-api/src/routes/videoSessions.ts
       └─ uses social-api/src/lib/vnl-auth.ts (Cognito service-account)
       └─ forwards to ${VNL_API_URL}/sessions[...]
       └─ persists local DDB record via VideoSessionRepository (per-doc history)

[ VNL — videonowandlater ]
   └─ infra/lib/stacks/api-stack.ts          ← API Gateway routes
   └─ backend/src/handlers/create-session.ts ← POST /sessions
   └─ backend/src/handlers/join-hangout.ts   ← POST /sessions/{id}/join
   └─ backend/src/handlers/end-session.ts    ← POST /sessions/{id}/end
       └─ AWS IVS RealTime: CreateStage / CreateParticipantToken
       └─ AWS IVS Chat (lobby_update events) — only for requireApproval flow
```

---

## The contract websocket-gateway expects (this is the API to clone)

Base URL = whatever `${VNL_API_URL}` is set to in the social-api environment. To swap, you'd point it at live-video-streaming's base URL and provide compatible auth.

### Auth

Today: Cognito `USER_PASSWORD_AUTH` against VNL's user pool. social-api caches an `IdToken` and sends it as `Authorization: Bearer <token>`.

- `social-api/src/lib/vnl-auth.ts` — `getVnlAuthToken()`
- Env vars consumed: `VNL_API_URL`, `VNL_COGNITO_USER_POOL_CLIENT_ID`, `VNL_SERVICE_USERNAME`, `VNL_SERVICE_PASSWORD`, `AWS_REGION`.

If live-video-streaming uses a different scheme (API key, signed JWT, mTLS), `social-api/src/lib/vnl-auth.ts` is the **single file** that needs to change. Easiest path: expose a Cognito-compatible bearer endpoint OR document a one-line replacement.

### Routes (all under the configured base URL — note: VNL has no `/api` prefix)

#### 1. `POST /sessions` — create a hangout

Request body (sent by social-api):
```json
{ "sessionType": "HANGOUT" }
```

Required success response (status `201`):
```json
{ "sessionId": "<string>" }
```
Other fields permitted; only `sessionId` is consumed by social-api (passed back to FE as `{ sessionId }`).

VNL reference: `videonowandlater/backend/src/handlers/create-session.ts` (handles BROADCAST/HANGOUT/STORY; we only need HANGOUT). Routed in `videonowandlater/infra/lib/stacks/api-stack.ts:148–162`.

#### 2. `POST /sessions/{sessionId}/join` — get a participant token

Request body: empty (social-api doesn't send a body; auth is Bearer header).

Required success response (status `200`):
```json
{
  "token": "<IVS Stage participant token>",
  "participantId": "<string>",
  "userId": "<string>"
}
```
- The `token` field is passed **straight to `new Stage(token, strategy)`** in the FE — see `frontend/src/lib/video/useHangoutEmbed.ts`. With AWS IVS, this is the JWT returned by `ivs-realtime:CreateParticipantToken`. The SDK is `amazon-ivs-web-broadcast`.
- The `participantId` and `userId` are echoed in UI tiles.
- VNL also returns `expirationTime` and `status: 'pending' | 'joined'` (lobby flow). The websocket-gateway integration **does not currently use either**, but parity is fine if you implement them.

Failure semantics that matter to the FE:
- `404` or `410` → FE clears the stale `activeCallSessionId` from Y.js meta and shows "This call has ended." See `frontend/src/hooks/useVideoCall.ts:101–110`.

VNL reference: `videonowandlater/backend/src/handlers/join-hangout.ts`. Routed in `videonowandlater/infra/lib/stacks/api-stack.ts:629–658`.

#### 3. `POST /sessions/{sessionId}/end` — end a session

Request body: empty (social-api doesn't send one).

Required success response (status `200`): any JSON. Body is not consumed — only the status code matters. Should be **idempotent** — the FE may call this twice (UI button + `sendBeacon` on tab close).

VNL reference: `videonowandlater/backend/src/handlers/end-session.ts`. Routed in `videonowandlater/infra/lib/stacks/api-stack.ts:207–219`.

#### 4. (Optional) Lobby/approval flow

VNL supports `requireApproval=true` on hangouts → `join` mints a SUBSCRIBE-only token and writes a lobby request. The websocket-gateway integration **does not use this path** (social-api always sends `{ sessionType: 'HANGOUT' }` with no `requireApproval`). Skip on day one; add if you ever want host-approval gating.

---

## Token semantics — the IVS dependency

The FE's `useHangoutEmbed` is hardcoded to `amazon-ivs-web-broadcast` (`Stage`, `LocalStageStream`, `SubscribeType`, `StageEvents`). Specifically:

- `frontend/src/lib/video/useHangoutEmbed.ts` constructs `new Stage(stageToken, strategy)` — a token only AWS IVS RealTime can mint.
- `frontend/src/lib/video/useActiveSpeaker.ts` reads volume metadata from IVS Stage events.
- Screen share is implemented as an additional `LocalStageStream` over the same Stage.

So there are **two viable paths** for live-video-streaming:

### Path A — IVS-compatible (smallest blast radius)

If live-video-streaming is also using AWS IVS RealTime under the hood, mint `CreateParticipantToken` against your own Stage ARN per session and return its `token` in `/join`. **No FE changes needed.** This is the recommended path if you want a true drop-in.

Key VNL bit to mirror: `videonowandlater/backend/src/handlers/join-hangout.ts:142–148`:
```ts
new CreateParticipantTokenCommand({
  stageArn,
  userId,
  duration: 720,                     // minutes; IVS max 20160
  capabilities: ['PUBLISH', 'SUBSCRIBE'],
  attributes: { userId },
})
```
IAM: `ivs:CreateParticipantToken` on `arn:aws:ivs:*:*:stage/*` (`api-stack.ts:647–653`).

### Path B — Non-IVS replacement (LiveKit / Janus / custom WebRTC SFU)

If live-video-streaming uses a different SFU, the contract above still works for sessions/lifecycle, but the **FE must also change**:

- Replace `frontend/src/lib/video/useHangoutEmbed.ts` with an SFU-specific implementation that:
  - takes the `{ token, participantId, userId }` returned by `/join`
  - publishes camera + mic and subscribes to remote tracks
  - exposes the same return shape: `{ participants, isJoined, error, isScreenSharing, toggleMute, toggleCamera, startScreenShare, stopScreenShare, leave }`
  - emits a `HangoutParticipant[]` per `frontend/src/lib/video/types.ts`
- Replace or rewrite `frontend/src/lib/video/useActiveSpeaker.ts` for whatever volume/speaking signal the new SDK exposes.
- `VideoCallPanel` itself should not need changes — it consumes only the hook's return.

The clean API line is `useHangoutEmbed`'s return type. If live-video-streaming ships an FE SDK, wrap it to produce that shape and the swap is contained to one file.

---

## Side-effects social-api expects (or, things that don't break if missing)

These are useful but not strict:

- **`sessionId` reused as a primary key** in the local DDB record (`vnlSessionId` column). Just needs to be a stable string per call. See `social-api/src/repositories/VideoSessionRepository.ts`.
- **Per-document conversation history** is computed locally by social-api — VNL doesn't have to track which doc a session belongs to. The `documentId` is sent in the body of each social-api request and only used for the local record. live-video-streaming doesn't need to know about documents at all.
- **`startedBy` / participant tracking**: again local to social-api. `/join` only needs to return who is now in the call (`userId`). Best-effort persistence on the social-api side; failures are logged, not surfaced.

---

## Env vars to swap when cutting over

In `social-api/.env` (or wherever it gets configured for the WSG service):

| var | today (VNL) | replace with |
|---|---|---|
| `VNL_API_URL` | `https://<id>.execute-api.us-east-1.amazonaws.com/prod` | live-video-streaming base URL |
| `VNL_COGNITO_USER_POOL_CLIENT_ID` | VNL Cognito client | new auth equivalent |
| `VNL_SERVICE_USERNAME` | VNL service user | new auth equivalent |
| `VNL_SERVICE_PASSWORD` | VNL service password | new auth equivalent |

If live-video-streaming uses a non-Cognito auth, the cleanest cut is to add a new code path in `social-api/src/lib/vnl-auth.ts` (gate on a `VIDEO_BACKEND` env var) rather than overload the existing one. We can rename the file/module as part of the cutover; nothing else imports it externally.

---

## Reference — the exact files to read on each side

**websocket-gateway (caller side):**
- `frontend/src/components/doc-editor/VideoCallPanel.tsx` — UI panel
- `frontend/src/hooks/useVideoCall.ts` — HTTP lifecycle (start / join / end)
- `frontend/src/hooks/useVideoSessions.ts` — history fetch
- `frontend/src/lib/video/useHangoutEmbed.ts` — IVS SDK integration
- `frontend/src/lib/video/useActiveSpeaker.ts` — speaker detection
- `frontend/src/lib/video/types.ts` — `HangoutParticipant` shape
- `social-api/src/routes/videoSessions.ts` — proxy + DDB persistence
- `social-api/src/lib/vnl-auth.ts` — Cognito service-account token cache
- `social-api/src/repositories/VideoSessionRepository.ts` — local record schema

**videonowandlater (current implementation to clone):**
- `infra/lib/stacks/api-stack.ts` — API Gateway routes (lines 143, 207, 629)
- `backend/src/handlers/create-session.ts` — POST /sessions
- `backend/src/handlers/join-hangout.ts` — POST /sessions/{id}/join (token mint + lobby flow)
- `backend/src/handlers/end-session.ts` — POST /sessions/{id}/end
- `backend/src/lib/ivs-clients.ts` — IVS RealTime / IVS Chat SDK clients
- `backend/src/repositories/session-repository.ts` — session + participants + lobby requests
- `backend/src/services/session-service.ts` — `createNewSession` (resource pool claim → stage ARN)
- `backend/src/domain/session.ts` — `SessionType`, `SessionStatus` enums

---

## Suggested action plan for live-video-streaming

1. **Inventory transport.** Confirm whether live-video-streaming is IVS-compatible (Path A) or a different SFU (Path B). This decision drives whether the FE has to change.
2. **Stand up the three routes** (`POST /sessions`, `POST /sessions/{id}/join`, `POST /sessions/{id}/end`) returning the shapes above. A stub returning a known-good IVS token for a pre-created Stage is enough to validate the wire.
3. **Implement service-account auth** (or document the chosen replacement). Mirror the `Authorization: Bearer <token>` pattern so social-api/vnl-auth doesn't need a structural rewrite.
4. **Verify with social-api locally.** Set `VNL_API_URL` to your local URL and confirm the WSG document editor video panel can create / join / end a call end-to-end.
5. **(If Path B) Write a `useHangoutEmbed` replacement** matching the existing return type. Keep the file name OR add a thin adapter so `VideoCallPanel.tsx` is untouched.
6. **Parity gaps to surface back to me:** screen share, active speaker detection, mute/camera toggles, recording semantics for `end-session`, lobby/approval (Path A nice-to-have).

When you're ready, ping back with: chosen path, route stubs, auth scheme, and a list of any FE shape changes that won't be backwards-compatible. I'll plan the cutover from this side.
