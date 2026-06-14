# VNL Control-Plane Scope — 2026-06-13

**Purpose:** Operator sign-off document for LVS IVS control-plane work needed to make
`videonowandlater` (VNL) drop AWS IVS entirely.
**Supersedes:** `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` (pre-Wave-7 baseline).
**Builds on:** `.agent/AUDIT-IVS-GAPS-2026-06-13.md` (same-day gap audit, pre-commit).
**Read-only investigation.** Sources checked: VNL backend (`backend/src/`) and web
(`web/src/`); LVS routes + git log through commit `5241229`.

---

## 1. Today — what IVS data-plane LVS ships

LVS implements the full IVS data-plane that VNL's hangout product needs: WHIP ingest
(`POST /api/channels/:arn/whip`), WHEP playback, HLS fan-out, per-channel chat
WebSocket, participant-token minting, timed-metadata injection, viewer-count tracking,
stream start/stop, moderation (DisconnectParticipant, DisconnectUser, chat ban), and
per-peer recording with WS-push lifecycle events. All of these were declared complete
in the IVS-parity Constitution (lines 52–89) and have been validated end-to-end in the
WSG Playwright harness. The data-plane is not the gap — the control-plane wrapping and
frontend SDK shims are.

---

## 2. What VNL Actually Uses — IVS Ops Called at Runtime

VNL imports three AWS SDK packages at runtime: `@aws-sdk/client-ivs`,
`@aws-sdk/client-ivs-realtime`, and `@aws-sdk/client-ivschat`. Deploy-time CDK
callsites (cleanup CustomResource, `CfnRecordingConfiguration`) are excluded.

| IVS Op | SDK Package | VNL Runtime Files | Frequency | Value Produced |
|---|---|---|---|---|
| `CreateStage` | `client-ivs-realtime` | `replenish-pool.ts` (1, hot-path Lambda) | Every pool replenishment cycle | `response.stage.arn`, `.endpoints.whip`, `.endpoints.events` — stored in DynamoDB pool; consumed at claim time |
| `CreateRoom` | `client-ivschat` | `replenish-pool.ts` (1, same Lambda, once per CreateStage) | Every pool replenishment cycle | `response.arn` — stored in DynamoDB pool as chat-room identifier |
| `CreateParticipantToken` | `client-ivs-realtime` | `join-hangout.ts`, `approve-lobby-request.ts`, `agent-runner.ts`, `stream-hangout.ts` CLI (4 files) | Every user join + every lobby-approve | `response.participantToken.token`, `.participantId`, `.expirationTime` — handed to the browser client |
| `SendEvent` | `client-ivschat` | `agent-runner.ts`, `admin-create-global-ban.ts`, `moderation-frame-sampler.ts`, `simulate-presence.ts` CLI, `poll-service.ts`, `qa-service.ts`, `reaction-service.ts`, `broadcast-service.ts`, and 14 additional handler/service files (22 runtime files total) | Every moderation, lobby, promo, reaction, poll, and Q&A broadcast | Server-sent custom events delivered to all chat participants |
| `GetStream` | `client-ivs` | `broadcast-service.ts` (1) | Polling interval (viewer count) | `response.stream?.viewerCount` — drives viewer-count display in broadcast dashboard |
| `DisconnectParticipant` | `client-ivs-realtime` | 6 moderation handlers | Per-moderation-action | Ejects a participant from the Stage |
| `DisconnectUser` | `client-ivschat` | 5 moderation handlers | Per-moderation-action | Disconnects a user from chat |
| `CreateChatToken` | `client-ivschat` | `join-hangout.ts` (hot path) | Every user join | Chat auth token delivered to browser |
| `StopStream` | `client-ivs` | 6 moderation handlers | Per-moderation-action | Terminates an active LL-HLS stream |
| `GetChannel` | `client-ivs` | `moderate-frame.ts` (1) | Per-moderation-event | Channel metadata for moderation context |
| `PutMetadata` | `client-ivs` | `stream-broadcast.ts` CLI (1) | On-demand promo trigger | Injects timed metadata into LL-HLS stream |

**Frontend SDK usage (VNL web, separate from backend AWS SDK):**

| SDK | VNL Web Files | Usage |
|---|---|---|
| `amazon-ivs-web-broadcast` | `useHangout.ts` (1 file, 332 LOC) | `Stage`, `StageStrategy`, `LocalStageStream`, `SubscribeType`, `StageEvents` for multi-participant video |
| `amazon-ivs-chat-messaging` | `ChatRoomProvider.tsx`, `useChatRoom.ts`, `ChatPanel.tsx` (3 runtime imports) + 15 type-only imports | `ChatRoom` class (`new ChatRoom({ regionOrUrl, tokenProvider })`, `.connect()`, `.sendMessage()`) + `SendMessageRequest` |

---

## 3. Per-Op LVS Scope

| IVS Op | LVS Status (as of `5241229`) | File Boundary | Effort | Notes |
|---|---|---|---|---|
| `CreateStage` | **SHIPPED** (`src/api/stages/create.js`, mounted at `src/handlers/api/index.js:330`) | `src/api/stages/create.js` (~150 LOC + `test/api/stages/stages.test.js` 240 LOC) | Done | Ships IVS Stage envelope; maps to internal channel-create + WHIP/WS endpoint templating from `LVS_BROWSER_URL` |
| `CreateRoom` | **SHIPPED** (`src/api/chat-rooms/create.js`, mounted at `src/handlers/api/index.js:322`) | `src/api/chat-rooms/create.js` (~20 LOC) | Done | Stateless stub; mints `arn:local:ivschat:room/<uuid>` and returns IVS CreateRoom envelope; LVS chat is implicit per-channel |
| `CreateParticipantToken` | **SHIPPED** (`src/api/channels/participantTokens.js`) | Commit `b72cffc` | Done | Returns `{ participantToken: { token, participantId, expirationTime, capabilities, duration } }` IVS envelope; top-level fields preserved for back-compat |
| `SendEvent` | **SHIPPED** (`src/api/channels/chat-events.js`, mounted at index.js:2047) | Commit `0b7e3c9` (Wave 7 Stream 4.2) | Done | Broadcasts typed frame on chat WS to all subscribers; IVS quota limits mirrored |
| `GetStream` | **PARTIAL** — route exists (`src/api/channels/stream-actions.js`) but response is flat | `src/api/channels/stream-actions.js` lines 177–184 | **S** (~5 LOC) | Returns `{ arn, state, startTime, viewerCount, channel: { arn } }`. VNL reads `response.stream?.viewerCount` — evaluates to `undefined ?? 0 = 0`. Not a crash but viewer counts are always 0 in broadcast dashboard. Fix: wrap in `{ stream: { arn, state, startTime, viewerCount, channelArn: arn } }` |
| `DisconnectParticipant` | **SHIPPED** (`DELETE /api/admin/channels/:arn/participants/:participantId`) | — | Done | — |
| `DisconnectUser` | **SHIPPED** (`DELETE /api/admin/channels/:arn/chat-users/:userId`) | — | Done | — |
| `CreateChatToken` | **SHIPPED** (`POST /api/channels/:arn/chat-tokens`) | — | Done | — |
| `StopStream` | **SHIPPED** (`POST /api/channels/:arn/stream/stop`, commit `2d6ee8c`) | — | Done | — |
| `GetChannel` | **SHIPPED** (`GET /api/channels/:arn`) | — | Done | — |
| `PutMetadata` | **SHIPPED** (`POST /api/channels/:arn/timed-metadata`) | — | Done | — |
| `amazon-ivs-web-broadcast` shim | **EXISTS** (`web-broadcast-shim/`) — deprecated, superseded by `@connorhoehn/lvs-client` | — | VNL import-swap | VNL's `useHangout.ts` swaps `from 'amazon-ivs-web-broadcast'` → `from '@connorhoehn/lvs-client'`; shim exports same class names. LVS-side work is done; VNL hasn't wired the swap yet |
| `amazon-ivs-chat-messaging` browser shim | **MISSING** — no `lvs-chat-messaging` package | `packages/lvs-chat-messaging/` (new) | **L** (~300 LOC + 80 LOC tests) | 3 runtime VNL web files import `ChatRoom` and `SendMessageRequest` as values (not type-only). Needs `class ChatRoom({ regionOrUrl, tokenProvider })` wrapping LVS `/api/channels/:arn/ws`; `.connect()`, `.disconnect()`, `.addListener()`, `.sendMessage()`. Largest remaining web-side gap. Needs operator sign-off before starting |

---

## 4. Recommended Sequencing

Phase 1 is a single focused session (~1 hour):

**Phase 1 — GetStream envelope fix (S, unblocks viewer-count in broadcast dashboard)**
- File: `src/api/channels/stream-actions.js` lines 177–184
- Change: wrap flat response in `{ stream: { ... } }` to match IVS shape
- VNL reads `response.stream?.viewerCount` — currently always 0
- Risk: zero; additive wrapper, no existing callers depend on flat shape for this
  endpoint (LVS's own consumers use `/api/channels/:arn` for metadata, not GetStream)
- ~5 LOC. Can ship in the same commit as any other housekeeping.

**Phase 2 — VNL-side import swap (operator decision needed first — see §5)**
- `useHangout.ts`: swap `from 'amazon-ivs-web-broadcast'` → `from '@connorhoehn/lvs-client'`
- Done on VNL side, not LVS side
- Unblocks video join without AWS IVS SDK dependency

**Phase 3 — `lvs-chat-messaging` browser shim (L, operator sign-off required)**
- New `packages/lvs-chat-messaging/` in LVS repo
- Unblocks VNL web's 3 runtime-import files (chat panel, room provider, ChatPanel)
- Without this, VNL web remains hard-linked to `amazon-ivs-chat-messaging`

**What is already done (no further LVS work needed):**
- CreateStage route (`/api/stages`)
- CreateRoom stub (`/api/chat-rooms`)
- participantToken IVS envelope (join-hangout + approve-lobby-request unblocked)
- SendEvent broadcast (22 backend files unblocked)
- All moderation endpoints (DisconnectParticipant, DisconnectUser, StopStream, GetChannel)
- CreateChatToken, PutMetadata, GetChannel

**Backend control-plane blocker count: 1 remaining** (GetStream envelope, ~5 LOC).

---

## 5. Open Questions for Operator Sign-Off

Per the Constitution's explicit request: "If `videonowandlater` needs control-plane
endpoints to drop AWS, that's new scope; file as a hub task with explicit operator
sign-off."

**Q1. Confirm scope closure on backend control-plane.**
The AUDIT-IVS-GAPS-2026-06-13 document listed 3 backend BLOCKERs. Two shipped same-day
(CreateStage, CreateRoom + participantToken envelope via commit `b72cffc` and `5241229`).
The only remaining backend gap is the GetStream `{ stream: { ... } }` envelope (~5 LOC).
Do you want this fixed as an immediate housekeeping commit, or bundled into VNL
integration work?

**Q2. VNL-side `useHangout.ts` import swap — who owns it?**
Swapping `from 'amazon-ivs-web-broadcast'` to `from '@connorhoehn/lvs-client'` in VNL's
`useHangout.ts` is a VNL-side change, not an LVS-side change. `@connorhoehn/lvs-client`
is already tested and shipped. Should this be done in the VNL repo now, or gated on the
e2e Playwright hangout spec going fully green first?

**Q3. `amazon-ivs-chat-messaging` shim — build it or rewrite VNL?**
Two paths:
  - **Path A:** Ship `packages/lvs-chat-messaging/` in LVS (~380 LOC). VNL's 3 runtime
    import files swap to it. Zero VNL logic change.
  - **Path B:** Rewrite VNL's `ChatRoomProvider`, `useChatRoom`, and `ChatPanel` against
    LVS's raw WebSocket directly (~100–150 LOC of VNL changes, no new LVS package).
  Path A is safer for VNL's codebase (identical API surface, minimal diff). Path B is
  faster to ship but touches VNL logic. Constitution says "no code work before sign-off."
  Which path?

**Q4. Timing relative to integration bug queue.**
The integration loop (black-screen regression, screen-share fan-out, recording playback)
is the current primary focus. The remaining control-plane gap (Q1 GetStream fix + Q3 chat
shim) is separable work. Should Phase 3 (chat shim) be deferred until the Playwright
hangout+recording specs are fully green, or run in parallel?

**Q5. CDK stack migration.**
When VNL drops `@aws-sdk/client-ivs*`, it also needs to drop the CDK
`CfnRecordingConfiguration` and ivs-cleanup CustomResource from its infra stack.
That's VNL-infra work (not LVS). Scoping it here so the operator knows it exists;
no LVS action needed unless VNL-infra is being coordinated through the hub.

---

## 6. Out of Scope — IVS Surface VNL Does Not Use

Zero runtime callsites in VNL for all of the following. Do not build unless VNL's
requirements change:

- `GetStage`, `UpdateStage`, `DeleteStage`, `ListStages` — VNL keys stages by DynamoDB
  session id, never enumerates via IVS.
- `GetStageSession`, `ListStageSessions`
- `GetParticipant`, `ListParticipants`, `ListParticipantEvents`
- Encoder/Ingest Configurations (`CreateIngestConfiguration`, 9 related commands) — VNL
  uses defaults.
- `StartComposition` and Composition suite — constitutionally out of scope.
- `ImportPlaybackKeyPair` / PlaybackKeyPair CRUD — no DRM in VNL or LVS.
- `PlaybackRestrictionPolicy` suite.
- `StartViewerSessionRevocation` — VNL achieves this via DisconnectParticipant.
- Tags (`TagResource`, `UntagResource`, `ListTagsForResource`).
- `BatchGetChannel`, `BatchGetStreamKey`, `ListStreams`, `GetStreamSession`,
  `ListStreamSessions`, `CreateStreamKey`, `DeleteStreamKey`, `ListStreamKeys`.
- `DeleteRoom`, `UpdateRoom`, `GetRoom`, `ListRooms` — VNL never manages room lifecycle
  beyond CreateRoom.
- `DeleteChannel`, `UpdateChannel`, `ListChannels` — `DeleteChannel` is shipped in LVS
  for completeness but VNL doesn't call it at runtime. `UpdateChannel` and `ListChannels`
  are CDK-only.
- IVS Chat `MessageReviewHandler` config — VNL classifies in Lambda.
- CDK ivs-cleanup CustomResource (`infra/lib/constructs/ivs-cleanup-resource.ts`) —
  deploy-time only; LVS drops the need for this construct entirely.
- `amazon-ivs-player` SDK — VNL's `AdOverlay.tsx` has a type-only import; no runtime
  dependency on the IVS player.

---

## Summary

| Category | Status |
|---|---|
| Backend control-plane — **SHIPPED** | CreateStage, CreateRoom, participantToken envelope, SendEvent, StopStream, GetStream, GetChannel, DisconnectParticipant, DisconnectUser, CreateChatToken, PutMetadata |
| Backend control-plane — **1 gap remaining** | GetStream response envelope (flat vs. `{ stream: { ... } }`) — ~5 LOC, S effort |
| Web SDK — **LVS-side SHIPPED** | `web-broadcast-shim` + `@connorhoehn/lvs-client` (VNL import swap pending, VNL-side) |
| Web SDK — **MISSING, needs sign-off** | `amazon-ivs-chat-messaging` browser shim (~380 LOC or VNL rewrite, Q3) |
| Operator decisions needed | Q1 (GetStream timing), Q2 (useHangout swap), Q3 (chat shim path), Q4 (sequencing), Q5 (CDK) |

*Investigation complete. No source files were changed.*
