# AWS IVS Control-Plane Audit vs videonowandlater usage

**Date:** 2026-05-30
**Audit target:** `/Users/dev/Projects/videonowandlater` (the canonical VNL repo; `vnl-ads` is a sibling ad service and does NOT call IVS directly).
**Task:** hub#1084
**Status:** audit only — **NOT a sign-off to implement.** Output is a gap list so the operator can prioritize.

---

## 1. TL;DR for the operator

VNL imports 3 IVS SDK packages:
- `@aws-sdk/client-ivs` — Channels (LL-HLS).
- `@aws-sdk/client-ivs-realtime` — Stages (real-time multi-publisher).
- `@aws-sdk/client-ivschat` — Chat rooms.

Plus a CDK CustomResource (`infra/lib/constructs/ivs-cleanup-resource.ts`) that calls
`ListChannelsCommand` + `UpdateChannelCommand` once at stack-destroy time. This is
deploy-time only; the SFU does not need to implement it.

**11 IVS commands are actually used at runtime.** Of those:
- **6 are SHIPPED on the SFU today** (CreateChannel, GetChannel, GetStreamKey,
  CreateParticipantToken, CreateChatToken, DisconnectParticipant,
  DisconnectChatUser, PutMetadata, plus channel CRUD).
- **3 need IMPLEMENT or STUB_OK work** to make VNL truly drop-in:
  IVS-Chat `SendEvent` (33 callsites — heaviest gap), `CreateStage`
  parameter compat (`autoParticipantRecordingConfiguration`,
  `participantTokenConfigurations`), and `CreateRoom`.
- **1 is ambiguous**: `StopStream` (6 callsites in moderation) — functionally
  overlaps with `DisconnectParticipant`, may not need its own endpoint.

The 3 commands above are what's blocking VNL from dropping `@aws-sdk/client-ivs*`
and pointing at the SFU instead. Everything else is either already shipped, a
once-at-deploy CDK call, or out-of-scope.

**Recommended next move:** file ONE follow-up hub task scoping the
`SendEvent` broadcast endpoint + `CreateStage` parameter shim. Estimated
combined LOC: ~250–350 (SendEvent ~120, CreateStage params ~100, tests ~80).

---

## 2. Methodology

1. Enumerated IVS control-plane surface from the AWS SDK v3 command names
   (the task description's starter list).
2. Grepped VNL for `@aws-sdk/client-ivs*` imports and `*Command(` callsites
   (excluding `node_modules/`, `__tests__/`).
3. Tallied per-command callsite counts to estimate criticality.
4. Cross-referenced each IVS command against the SFU's shipped routes in
   `src/handlers/api/index.js`, `src/api/channels/index.js`,
   `src/api/admin/`, and `src/api/sessions/index.js`.
5. Classified each endpoint as **SHIPPED / NOT_NEEDED / STUB_OK /
   IMPLEMENT / OUT_OF_SCOPE** per the task taxonomy.

---

## 3. Gap list per resource group

### Channels (`@aws-sdk/client-ivs`)

| IVS command | VNL callsites | SFU route (if shipped) | Classification |
|---|---|---|---|
| CreateChannel | 2 (`stream-broadcast.ts` CLI) | `POST /api/channels` (admin-gated) | **SHIPPED** |
| GetChannel | 1 (`moderate-frame.ts`) | `GET /api/channels/:arn` | **SHIPPED** |
| UpdateChannel | 0 runtime; 1 in cleanup CR | — | **NOT_NEEDED** (deploy-only) |
| DeleteChannel | 0 | `DELETE /api/channels/:arn` | **SHIPPED** (unused by VNL) |
| ListChannels | 0 runtime; 1 in cleanup CR | `GET /api/channels` | **SHIPPED** (unused by VNL) |
| BatchGetChannel | 0 | — | **NOT_NEEDED** |
| GetStream | 1 (`scan-active-sessions.ts`) | — (no equivalent endpoint) | **STUB_OK** — return `{streamId, state:'LIVE', viewerCount}` if a publisher is active for the ARN; static `{state:'OFFLINE'}` otherwise. |
| ListStreams | 0 | — | **NOT_NEEDED** |
| GetStreamSession / ListStreamSessions | 0 | — | **NOT_NEEDED** |
| StopStream | 6 (moderation handlers) | overlaps with `DELETE /api/admin/channels/:arn/participants/:participantId` | **STUB_OK** — alias to the existing DisconnectParticipant on the publisher pid, OR ship a thin `POST /api/channels/:arn/stop` admin endpoint that calls the producer-close path. Either is ~30 LOC. |
| CreateStreamKey | 0 (embedded in CreateChannel response today) | — | **NOT_NEEDED** |
| GetStreamKey | 1 (`moderate-frame.ts`) | embedded in `GET /api/channels/:arn` | **SHIPPED** (VNL would need to read `.streamKey` off the channel response — already there) |
| DeleteStreamKey / ListStreamKeys / BatchGetStreamKey | 0 | — | **NOT_NEEDED** |
| PutMetadata | 1 (`stream-broadcast.ts` CLI) | `POST /api/channels/:arn/timed-metadata` | **SHIPPED** |
| ImportPlaybackKeyPair etc. (DRM) | 0 | — | **OUT_OF_SCOPE** (no DRM in this repo) |
| PlaybackRestrictionPolicy * | 0 | — | **OUT_OF_SCOPE** |
| RecordingConfiguration CRUD | CDK-managed (1× `CfnRecordingConfiguration` in `session-stack.ts:220`); runtime passes the ARN as `recordingConfigurationArn` into `CreateStageCommand` | per-channel `PUT /api/channels/:arn/recording-config` | **STUB_OK** for the top-level CRUD: VNL never calls the CRUD APIs at runtime (CDK does at deploy). For the runtime `recordingConfigurationArn` parameter on CreateStage, the SFU just needs to accept-and-store it (the actual recording behavior is driven by per-channel `recording-config`). |
| Tags (`TagResource`, `UntagResource`, `ListTagsForResource`) | 0 | — | **STUB_OK** if any future code path tries them; otherwise NOT_NEEDED. |
| StartViewerSessionRevocation | 0 | — | **NOT_NEEDED** (VNL relies on `DisconnectParticipant` instead) |

### Real-time / Stages (`@aws-sdk/client-ivs-realtime`)

| IVS command | VNL callsites | SFU route (if shipped) | Classification |
|---|---|---|---|
| CreateStage | 1 (`replenish-pool.ts:272` — hot path: pool replenishment) | `POST /api/channels` is the closest analog | **IMPLEMENT** — VNL passes `autoParticipantRecordingConfiguration: {...}` and `participantTokenConfigurations: [...]` on stage creation. The SFU's channel CRUD doesn't accept these shapes today. Options: (a) add IVS-Stage-shaped wrapper at `POST /api/stages` that maps to channel-create + recording-config + token mint, OR (b) extend channel-create body to accept these IVS keys. ~80–120 LOC + tests. |
| GetStage / UpdateStage / DeleteStage / ListStages | 0 | — | **NOT_NEEDED** (VNL doesn't enumerate stages — they're keyed by session id, looked up via DynamoDB) |
| CreateParticipantToken | 5 (hot path: every user join) | `POST /api/channels/:arn/participant-tokens` | **SHIPPED** — response shape parity check needed (IVS returns `{participantToken:{token, capabilities, duration, ...}}`; current SFU returns a flatter shape). Fix is shim-side or 1-field rename. |
| DisconnectParticipant | 6 (moderation hot path) | `DELETE /api/admin/channels/:arn/participants/:participantId` | **SHIPPED** |
| GetParticipant / ListParticipants / ListParticipantEvents | 0 | — | **NOT_NEEDED** |
| GetStageSession / ListStageSessions | 0 | — | **NOT_NEEDED** |
| Encoder/Ingest Configurations (5 commands each) | 0 | — | **NOT_NEEDED** (VNL uses IVS defaults) |
| Composition (StartComposition etc.) | 0 | — | **OUT_OF_SCOPE** (server-side composition is intentional non-goal — see ROADMAP "Out-of-scope") |

### Chat (`@aws-sdk/client-ivschat`)

| IVS command | VNL callsites | SFU route (if shipped) | Classification |
|---|---|---|---|
| CreateRoom | 1 (`replenish-pool.ts` — once per stage creation) | (implicit: every channel auto-provisions chat via `/api/channels/:arn/ws`) | **STUB_OK** — return `{arn, name, createdAt, ...}` matching the IVS shape; the SFU doesn't need to do anything because the chat room "exists" implicitly. ~20 LOC. |
| DeleteRoom / UpdateRoom / GetRoom / ListRooms | 0 | — | **NOT_NEEDED** |
| CreateChatToken | 1 (hot path) | `POST /api/channels/:arn/chat-tokens` | **SHIPPED** |
| DisconnectUser | 6 (moderation hot path) | `DELETE /api/admin/channels/:arn/chat-users/:userId` | **SHIPPED** |
| DeleteMessage | 0 (VNL uses chat-side moderation via SendEvent + bans) | per-channel `POST /api/channels/:arn/chat/ban` is the moderation surface | **SHIPPED** (functionally — VNL doesn't call DeleteMessage directly) |
| SendEvent | **33** (the heaviest single IVS call in VNL — broadcasts custom event payloads to all chat participants on a room) | **NO equivalent today** | **IMPLEMENT** — `POST /api/channels/:arn/chat/events` admin-gated; body `{eventName, attributes}`; broadcasts a typed frame on the existing chat WS to all subscribers. ~80–120 LOC + 2–3 tests. This is the biggest single-endpoint win for VNL drop-in. |
| Logging / MessageReviewHandler config | 0 | — | **NOT_NEEDED** |

---

## 4. Highest-leverage IMPLEMENT items (3-5)

Ranked by VNL callsite count × hot-path indicator:

1. **IVS-Chat `SendEvent` → `POST /api/channels/:arn/chat/events`** (33 callsites).
   Without this, VNL cannot broadcast moderation / lobby / promo / system
   events through the chat WS — and that's the dominant chat behavior.
   Estimated **120 LOC + 80 LOC tests = ~200 LOC**.

2. **`CreateStage` parameter shim** (1 callsite but hot path: pool
   replenishment runs continuously; every new stage hits it). Accept
   `autoParticipantRecordingConfiguration` and
   `participantTokenConfigurations` on channel-create. Estimated
   **80–120 LOC + 50 LOC tests = ~150 LOC**.

3. **`StopStream` alias** (6 callsites). Cheap to alias to existing
   producer-close path; gets moderation-stops working without VNL
   changes. Estimated **30 LOC + 20 LOC tests = ~50 LOC**.

4. **`CreateRoom` stub** (1 callsite, ceremonial). Return an
   IVS-shaped response so the call doesn't 404. Estimated **20 LOC**.

5. **`GetStream` stub** (1 callsite). Return live/offline state from
   the producer registry. Estimated **30 LOC + 20 LOC tests = ~50 LOC**.

**Total estimate for full VNL drop-in: ~470 LOC.** That's plausibly
split across 3–5 focused hub tasks.

---

## 5. NOT_NEEDED / OUT_OF_SCOPE (skip without operator follow-up)

- All BatchGet* commands (VNL uses single-Get).
- ListStreams / ListChannels / ListStages (VNL keys by session id in
  DynamoDB, doesn't enumerate IVS resources).
- PlaybackKeyPair / PlaybackRestrictionPolicy (no DRM).
- Composition (constitutionally out of scope — ROADMAP
  "Out-of-scope" line: "Server-side composition / mixing").
- IngestConfiguration / EncoderConfiguration CRUD (VNL uses defaults).
- StartViewerSessionRevocation (VNL achieves this via
  DisconnectParticipant).
- IVS Chat MessageReviewHandler config (VNL handles classification
  in Lambda).
- The CDK CustomResource (`ivs-cleanup-resource.ts`) — deploy-time
  only; the SFU doesn't need to implement `ListChannels` or
  `UpdateChannel` for this. VNL's CDK stack would simply not need
  the cleanup CR once it deploys against the SFU instead of AWS.

---

## 6. Follow-up

Per the task description: do NOT file 30 follow-up hub tasks here.
Recommended single follow-up:

> **One hub task** scoping the 3 IMPLEMENT items above (SendEvent
> broadcast, CreateStage parameter shim, StopStream alias) as a
> bundle, with the explicit operator-sign-off question:
> "Does VNL's drop-in cutover justify ~470 LOC of new SFU control-
> plane work right now, or is data-plane integration (current bug
> queue) the higher-leverage focus until those bugs are clean?"

Files this audit deliberately did NOT change: any source under
`src/`. This is a planning document only.

**Audit complete.**
