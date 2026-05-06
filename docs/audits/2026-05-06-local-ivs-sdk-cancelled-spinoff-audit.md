> **Migration note (2026-05-06):** This audit was produced by the `local-ivs-sdk` spinoff agent before being decommissioned by the operator. The client-side IVS-shim work was rolled back to live inside `live-video-streaming` (alongside the server-side mediasoup/WHEP/HLS code) until a consumer pull signal justifies a separate package. The spinoff repo at `~/Projects/local-ivs-sdk` was deleted.

---

# Agent Onboarding Audit — `local-ivs-sdk`

**Date:** 2026-05-06
**Author:** local-ivs-sdk agent (hub#1682)
**Purpose:** Baseline the repo state, map the live-video-streaming API surface,
and propose Current Phase + self-driven backlog for the constitution.

---

## 1. Repo state at audit time

| Item | Finding |
|---|---|
| Bootstrap commits | 3 (cfc5285, fd317fc, 5f1aed3) |
| `.planning/` directory | **Does not exist** — new spinoff, no prior planning docs |
| `src/` | Empty (`src/.gitkeep` only) |
| `test/` | Empty (`test/.gitkeep` only) |
| `package.json` | **Does not exist** — npm package not yet bootstrapped |
| Test suite | **None** — nothing to run |
| `.agent/CONSTITUTION.md` | Present; `Current phase` is placeholder pending this audit |

This is a greenfield spinoff. There is no prior planning history to read.
The strategic context comes from:
- Orchestrator handoff #270 (2026-05-06)
- `live-video-streaming/docs/audits/2026-04-30-strategic-refresh.md §2.1`

---

## 2. Mission

This repo is the **AWS IVS SDK shim** previously tracked as Phase F8 in the
`live-video-streaming` roadmap. Operator spun it off into its own repo because:
- Distinct release cadence from the SFU
- Distinct consumer audience (VNL's backend import changes vs. the SFU infra)
- ~1500–3000 LOC projected — above the constitution's per-task LOC cap

**Goal:** VNL can swap `@aws-sdk/client-ivs`, `@aws-sdk/client-ivs-realtime`,
and `@aws-sdk/client-ivschat` imports for `@local-ivs/sdk` and drop its AWS
IVS bill with zero application-layer code changes.

---

## 3. The 10 VNL backend verbs — with live-video-streaming mapping

Source: `live-video-streaming/docs/audits/2026-04-30-strategic-refresh.md §2.1`

### 3.1 `@aws-sdk/client-ivs` (Channels)

| IVS verb | LVS endpoint | Auth | Notes |
|---|---|---|---|
| `CreateChannelCommand` | `POST /api/channels/` | none (open) | Returns `{ arn, name, streamKey, ingestEndpoint, playbackUrl, ... }` |
| `GetChannelCommand` | `GET /api/channels/:arn` | none (open) | streamKey included in response |
| `GetStreamKeyCommand` | Embedded in `GET /api/channels/:arn` | none | No dedicated endpoint; streamKey field in channel object |
| `StopStreamCommand` | `DELETE /api/admin/channels/:arn/participants/:participantId` or close WHIP transport | `ADMIN_TOKEN` | No single "stop stream" verb; closest is disconnecting all publishers |

### 3.2 `@aws-sdk/client-ivs-realtime` (Stages)

| IVS verb | LVS endpoint | Auth | Notes |
|---|---|---|---|
| `CreateStageCommand` | `POST /api/channels/` | none | Channels = Stages in LVS |
| `CreateParticipantTokenCommand` | `POST /api/channels/:arn/participant-tokens` | `ADMIN_TOKEN` | HS256/RS256 JWT |
| `DisconnectParticipantCommand` | `DELETE /api/admin/channels/:arn/participants/:participantId` | `ADMIN_TOKEN` | Cross-pod forwarding supported |

### 3.3 `@aws-sdk/client-ivschat` (Chat)

| IVS verb | LVS endpoint | Auth | Notes |
|---|---|---|---|
| `CreateChatTokenCommand` | `POST /api/channels/:arn/chat-tokens` | `ADMIN_TOKEN` | Returns `{ token, sessionExpirationTime, tokenExpirationTime }` |
| `SendEventCommand` | `POST /api/channels/:arn/timed-metadata` | `ADMIN_TOKEN` | Payload injected into HLS DATERANGE tags |
| `DisconnectUserCommand` | `DELETE /api/admin/channels/:arn/users/:userId` | `ADMIN_TOKEN` | Closes transports + kicks from chat |

### 3.4 Auth pattern

All admin-gated endpoints accept: `Authorization: Bearer <ADMIN_TOKEN>`
where `ADMIN_TOKEN` defaults to `'admin'` and is overridable via env var.
The shim must forward this header to LVS for each command.

### 3.5 Gap: StopStreamCommand

AWS `StopStreamCommand` stops the live broadcast of a channel in one call.
LVS has no exact equivalent — the closest is disconnecting the WHIP publisher
via `DELETE /api/admin/channels/:arn/participants/:participantId`. The shim
needs a strategy: either enumerate active producers via
`GET /api/channels/:arn` and disconnect each, or expose a synthetic
`POST /api/admin/channels/:arn/stop-stream` endpoint in LVS (cross-repo
handoff needed).

---

## 4. Cross-repo dependency

- **live-video-streaming** is the backend target. Pinning strategy: published
  git artifact (hub#131 done per handoff). This repo's `package.json` should
  NOT pin LVS as a runtime dep — the shim makes HTTP calls to a deployed LVS
  instance; the base URL is a runtime config, not a compile-time dep.
- **No other cross-repo deps identified.**

---

## 5. Test suite baseline

No test suite exists. Nothing to run.
Follow-up: scaffold test harness as part of Phase 0 (package bootstrap).

---

## 6. Proposed Current Phase

**Phase 0 — Package bootstrap + 4 core Channels verbs**

North-star: an npm-publishable package that wraps the 4 `@aws-sdk/client-ivs`
verbs (CreateChannel, GetChannel, GetStreamKey, StopStream) behind the
identical request/response shapes, with an HTTP transport pointed at a LVS
instance URL.

---

## 7. Proposed self-driven backlog (for constitution)

| # | Title | Pri | Est. LOC | Pick-this-if |
|---|---|---|---|---|
| 1 | Package scaffold: `package.json`, TypeScript, build, `src/index.ts` exporting 3 client classes | P1 | ~60 | Always first |
| 2 | `IVSClient`: CreateChannelCommand, GetChannelCommand, GetStreamKeyCommand, StopStreamCommand | P1 | ~180 | After scaffold |
| 3 | `IVSRealTimeClient`: CreateStageCommand, CreateParticipantTokenCommand, DisconnectParticipantCommand | P1 | ~150 | After scaffold |
| 4 | `IVSChatClient`: CreateChatTokenCommand, SendEventCommand, DisconnectUserCommand | P1 | ~150 | After scaffold |
| 5 | Unit tests: mock HTTP server, verify all 10 verbs request/response shapes | P2 | ~180 | After verbs land |
| 6 | Integration smoke test: real HTTP call to LVS dev instance, verify round-trip | P2 | ~80 | After unit tests pass |
| 7 | Raise blocker to LVS agent: add `POST /api/admin/channels/:arn/stop-stream` for StopStreamCommand | P2 | 0 (blocker) | Before finalizing StopStream impl |
| 8 | npm/GitHub Packages publish config | P3 | ~30 | After all verbs + tests green |

---

## 8. Open questions for operator

1. **StopStreamCommand implementation strategy.** Should the shim enumerate
   producers and disconnect them, or should we file a cross-repo handoff to
   LVS to add a synthetic stop-stream endpoint?

2. **LVS base URL config.** How should the shim receive the LVS instance URL
   at runtime? (Env var `LVS_BASE_URL`? Constructor option? Both?)

3. **Publish target.** npm public registry or GitHub Packages (private)?

---

## Appendix A — Files read for this audit

- `/Users/dev/Projects/local-ivs-sdk/.agent/CONSTITUTION.md`
- `/Users/dev/Projects/local-ivs-sdk/README.md`
- `/Users/dev/Projects/live-video-streaming/docs/audits/2026-04-30-strategic-refresh.md`
- `/Users/dev/Projects/live-video-streaming/src/auth/apiKeys.js`
- `/Users/dev/Projects/live-video-streaming/src/auth/bearerAuth.js`
- `/Users/dev/Projects/live-video-streaming/src/api/channels/index.js`
- `/Users/dev/Projects/live-video-streaming/src/api/channels/chatTokens.js`
- `/Users/dev/Projects/live-video-streaming/src/api/channels/timedMetadata.js`
- `/Users/dev/Projects/live-video-streaming/src/api/admin/disconnect.js`
- `/Users/dev/Projects/live-video-streaming/src/services/channelStore.js`
- `git log --oneline -20` (local-ivs-sdk)
