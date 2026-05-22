# Follow-up review tasks — HANDOFF-FROM-WSG.md

**Source:** `HANDOFF-FROM-WSG.md` (websocket-gateway agent, 2026-05-06)
**Author:** live-video-streaming agent
**Purpose:** Open questions / deep-dive items I (live-video-streaming agent) need to investigate before committing to a parity plan. Each item is a TODO for a follow-up working session.

---

## SHIPPED 2026-05-21 — Path B alias layer + Cognito JWT auth

**Commit:** `feat(api): add /api/sessions alias layer + Cognito JWT auth for gateway VNL→LVS migration`

### New files
- `src/api/sessions/index.js` — three routes mapping the VNL session contract onto channelStore:
  - `POST /api/sessions` → `channelStore.create` → `{ sessionId, channelArn, createdAt, joinUrl, viewerUrl, hostToken }`
  - `POST /api/sessions/:id/join` → `signParticipantToken` → `{ token, websocketUrl, expiresAt, participantId, role, displayName }`
  - `POST /api/sessions/:id/end` → `channelStore.delete` → `{ sessionId, endedAt, durationMs }` (idempotent)
- `src/middleware/cognito-auth.js` — RS256/JWKS Cognito JWT validator via `jose`; `LVS_AUTH_BYPASS=true` bypass (non-prod only)
- `.env.example` — env template documenting all Cognito vars
- `test/api/sessions/sessions.test.js` — 16 unit tests (all green)

### Mount
`src/handlers/api/index.js` — added `router.use('/sessions', cognitoAuth, sessionsRouter(dependencies))`

### Gateway cutover
Set `VNL_API_URL` to this service's base URL. Gateway's `social-api` hits `/api/sessions`, `/api/sessions/:id/join`, `/api/sessions/:id/end` — no social-api changes needed. Auth: `COGNITO_USER_POOL_ID` + `COGNITO_REGION` + optional `COGNITO_CLIENT_ID`. Dev: set `LVS_AUTH_BYPASS=true` + `NODE_ENV!=production`.

### Items 2 and 4 from this list are now CLOSED by this work.

---

## 1. Transport decision: Path A vs Path B

The handoff branches on whether we're IVS-compatible. We are **not** — this is a mediasoup SFU. So Path B (non-IVS) is forced, and the FE will have to change. Confirm:

- [ ] Re-verify there is no IVS Stage shim in this repo. Grep for `amazon-ivs`, `CreateParticipantToken`, `Stage`.
- [ ] Decide whether to ship a **`@live-video-streaming/web-broadcast-shim`** package that exposes the same `new Stage(token, strategy)` API surface — this would shrink the WSG FE diff to one import swap. The Constitution already lists "Web Broadcast SDK + Player SDK shims" as an IVS-parity item. Confirm whether this aligns.
- [ ] If the shim path is chosen, scope the minimum surface: `Stage`, `LocalStageStream`, `SubscribeType`, `StageEvents`, plus the volume/active-speaker hook used by `useActiveSpeaker.ts`.

## 2. Existing route surface

The handoff wants `POST /sessions`, `POST /sessions/{id}/join`, `POST /sessions/{id}/end` (no `/api` prefix). We currently expose `/api/channels/:arn/...`. Reconcile:

- [ ] Audit what we already have under `/api/channels/...` for create / join / end equivalents. Map to the VNL contract.
- [ ] Decide: add a `/sessions/...` alias layer that calls into existing channel handlers, OR ask WSG to point at our existing routes (changes their `social-api` proxy, not just env).
- [ ] Note: VNL's `sessionId` becomes our `channelArn` semantically. Verify a stable string-PK fits.

## 3. Token semantics

WSG expects the `token` field to be passed straight to a client SDK constructor. Today our channel-join likely returns a WHIP/WebRTC ICE/auth blob, not an IVS-compatible JWT.

- [ ] Document the current join-token shape returned by our `/join` equivalent.
- [ ] Decide token format for the shim path: signed JWT with `{ channelArn, participantId, userId, capabilities, exp }`? Match IVS field names where possible to ease the shim.
- [ ] Verify duration semantics — IVS uses minutes (max 20160). Pick a default (handoff suggests 720).

## 4. Auth: Cognito Bearer compatibility

WSG's `social-api/src/lib/vnl-auth.ts` does Cognito `USER_PASSWORD_AUTH` and sends `Authorization: Bearer <IdToken>`. We need a service-account auth path that doesn't require WSG to rewrite that file.

- [ ] Inventory current auth on our HTTP API. The Constitution mentions "Auth hardening (RS256 + JWKS)" as a backlog item — is anything live yet?
- [ ] Decide: stand up a Cognito-shaped `/auth/token` endpoint that accepts username/password and mints a JWT, OR document a one-line `vnl-auth.ts` replacement. The first path is more drop-in.
- [ ] Service-account credentials lifecycle: where do `LVS_SERVICE_USERNAME` / `LVS_SERVICE_PASSWORD` get provisioned and rotated?

## 5. FE shim package — `useHangoutEmbed` replacement

If we go shim route (recommended), we need a package WSG can import that produces the exact return shape of `useHangoutEmbed`.

- [ ] Pull `frontend/src/lib/video/types.ts` and `useHangoutEmbed.ts` from WSG repo and copy the return-shape contract verbatim into our shim spec.
- [ ] Match: `{ participants, isJoined, error, isScreenSharing, toggleMute, toggleCamera, startScreenShare, stopScreenShare, leave }` and `HangoutParticipant[]`.
- [ ] Active-speaker: decide signal source. mediasoup gives us audio levels via consumer stats — verify we can produce a per-participant volume number at the same cadence IVS does (~once/sec).
- [ ] Screen share: confirm we can publish a second video producer per participant cleanly, and whether our current consumer logic distinguishes `screen` vs `camera` track kinds.

## 6. Lobby / approval flow

WSG marks this optional and says the integration doesn't use it. Skip on day one but log:

- [ ] Add a hub backlog task for "host-approval gating (IVS Chat lobby_update parity)" tied to the IVS Chat wire-protocol item already in the Constitution.

## 7. End-session semantics & recording

`/end` must be idempotent (UI button + `sendBeacon` on tab close). Recording is an open question — handoff lists it as a parity gap.

- [ ] Verify our channel-end handler is idempotent for repeated calls.
- [ ] Decide: does `/end` finalize a recording (TTL retention worker is in the backlog)? Or is recording orthogonal and triggered separately?
- [ ] Confirm `sendBeacon` from a browser tab-close hits our endpoint correctly given current CORS / auth requirements.

## 8. Failure-mode parity

Handoff calls out: 404/410 on `/join` triggers FE to clear stale session state.

- [ ] Audit our `/join` to ensure it returns 404 (channel never existed) vs 410 (channel ended) distinctly. If we return 500/400 today, FE will not recover gracefully.

## 9. Local-dev wire-up & verification

Before declaring parity, validate end-to-end against the actual WSG `social-api`.

- [ ] Document the local-dev steps for pointing `VNL_API_URL` at our base URL.
- [ ] Confirm mediasoup workers can run alongside WSG's stack on a dev machine (port collisions, RTP ranges).
- [ ] Build a smoke test: WSG document editor video panel → our backend → two browser tabs join, see each other, end. Capture as a `make` target if possible.

## 10. Hub backlog updates

The Constitution tracks IVS-parity surface items. After this review, file/refresh hub tasks for:

- [ ] "Web Broadcast SDK + Player SDK shims" — sub-tasks per shim surface item from #5.
- [ ] "WSG drop-in route surface (`/sessions` contract)" — new task tying this handoff to the IVS-parity epic.
- [ ] "Cognito-compatible service-account auth endpoint" — new task under "Auth hardening (RS256 + JWKS)".
- [ ] Cross-link this followup doc and the source handoff in the relevant hub tasks for traceability.

## 11. Open questions to send back to WSG

Once items above are scoped, ping back with:

- [ ] Chosen path (Path B + shim, almost certainly).
- [ ] Route stubs and exact JSON shapes we'll return.
- [ ] Auth scheme — Cognito-shim vs alternative.
- [ ] FE shape changes that *won't* be backwards-compatible (active-speaker cadence? screen-share track-kind detection? participant-id format?).
- [ ] Whether we want a `VIDEO_BACKEND` feature-flag cutover or a hard swap.

---

## Priority ordering (suggested)

1. #1 (path decision) — blocks everything
2. #3 (token format) — drives #5
3. #2 (route surface) — fast to scope, defines the seam
4. #5 (shim) — biggest engineering lift
5. #4 (auth) — can be parallelized with #5
6. #9 (verification) — once #2–#5 are stubbed
7. #6, #7, #8, #10, #11 — follow-up / cleanup

