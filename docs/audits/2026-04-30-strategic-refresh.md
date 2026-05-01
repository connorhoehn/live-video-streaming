# Strategic Refresh Audit — `live-video-streaming` as IVS Replacement

**Date:** 2026-04-30
**Author:** live-video-streaming agent (hub#139, in response to handoff#56 from orchestrator)
**Purpose:** Re-frame the open backlog under the new strategic position
("planned AWS-IVS replacement for `videonowandlater`") that orchestrator
declared in handoff#56. Supersedes parts of the original kickoff audit
(`2026-04-30-agent-onboarding-audit.md` §4–5) where the original was
inward-looking on the distributed-core migration only.

---

## 1. Strategic position (per orchestrator handoff#56)

This repo is **infrastructure**, not "an app." Specifically: the
streaming-backend replacement for `videonowandlater` (VNL), which today
runs on AWS IVS. The dependency picture target-state:

```
                         (signaling / presence pub-sub)
                                  ▲
                                  │
                                  ▼
   distributed-core ──────► live-video-streaming ◄──── websocket-gateway
   (CRDT, presence, room    (this repo —              (chat / presence
    state, membership)       SFU + IVS-API surface)    fan-out)
                                  ▲
                                  │
                                  └── consumed by ──► videonowandlater
                                                      (web + mobile
                                                       social app)
```

All cross-project deps go via **published git artifacts only**
(hub#103 policy). No filesystem paths, no `npm link`, no
sibling-imports. The current `file:../distributed-core` pin is a
known violation, tracked in hub#131 (blocked on upstream publish).

---

## 2. What VNL actually uses from IVS today

Read-only audit of `~/Projects/videonowandlater/`. Concrete IVS surfaces
in active use:

### 2.1 Backend — AWS SDK v3 calls

```
@aws-sdk/client-ivs:
  CreateChannelCommand        — provisions broadcast channels
  GetChannelCommand           — read channel metadata
  GetStreamKeyCommand         — fetch stream key for OBS / RTMP
  StopStreamCommand           — admin stream takedown

@aws-sdk/client-ivs-realtime  (Stages):
  CreateStageCommand          — provision real-time hangout rooms
  CreateParticipantTokenCommand — short-lived JWT for WHIP/WHEP
  DisconnectParticipantCommand  — moderation kick

@aws-sdk/client-ivschat:
  CreateChatTokenCommand      — short-lived JWT for chat WebSocket
  SendEventCommand            — server-side event broadcast
                                (used for: ad_overlay, captions,
                                 user_kicked, session_kill)
  DisconnectUserCommand       — chat-side moderation kick
```

That's **10 concrete API verbs** from 3 clients. The full IVS API has
~80; VNL exercises only a slice.

### 2.2 Frontend — IVS client SDKs

```
amazon-ivs-chat-messaging  ^1.1.1   — ChatRoom, SendMessageRequest, ChatMessage
amazon-ivs-player          ^1.49.0  — HLS player; TEXT_METADATA_CUE for ads
amazon-ivs-web-broadcast   ^1.32.0  — Stage, LocalStageStream (WHIP)
```

**Tightly-coupled use cases** (skim of `videonowandlater/web/src/features/`):

- `features/chat/` — chat panel, message moderation, kick events, all on
  IVS Chat WebSocket.
- `features/captions/` — captions broadcast piggybacks on IVS Chat
  events (`event === 'caption'`).
- `features/ads/` — overlay payloads delivered via IVS Player's
  TEXT_METADATA_CUE (broadcast channels) and IVS Chat events
  (`event === 'ad_overlay'`, hangout/Stages channels).

### 2.3 What this means

For VNL to drop AWS IVS and use this repo, we need:

- **All 10 backend API verbs** with the same shape (or via an SDK shim
  that translates).
- **A WebSocket chat protocol** wire-compatible enough for
  `amazon-ivs-chat-messaging` — OR an SDK shim like
  `@local-ivs/chat-messaging` exposing the same `ChatRoom` /
  `SendMessageRequest` surface.
- **HLS player TEXT_METADATA_CUE equivalents** — i.e., timed metadata
  embedded in HLS playlist segments (ID3 tags in TS, EMSG in fMP4).
- **Web Broadcast SDK shim** for the Stage/WHIP frontend.

---

## 3. Where the existing roadmap stands vs. those gaps

Cross-referencing `ROADMAP.md` (Phase F + Phase G) against the gaps:

| VNL needs | Status | Tracked in |
|---|---|---|
| Channels CRUD (CreateChannel, GetChannel, etc.) | ✅ done | ROADMAP B1, validate-channel-pinning |
| Stream key issuance (GetStreamKey) | ✅ done | ROADMAP B1 |
| WHIP ingest (Stages broadcast) | ✅ done | ROADMAP B2b |
| WHEP playback | ✅ done | ROADMAP B2c |
| HLS playback | ✅ done | ROADMAP D2 |
| Recording (channel + S3) | ✅ code, not soaked | ROADMAP D4 |
| JWT participant tokens (HS256) | ✅ done | ROADMAP C2 |
| **IVS Chat WebSocket wire-compat** | ❌ DEFERRED | Phase G6 (~½ day est) |
| **AWS SDK shim package (F8/G3)** | ❌ DEFERRED | Phase F8 (~1 day est) |
| **Web Broadcast SDK shim (G1)** | ❌ scaffold only | `web-broadcast-shim/` empty-ish |
| **Player SDK shim (G2)** | ❌ scaffold only | `player-shim/` empty-ish |
| **HLS Timed Metadata** | ❌ NOT IN ROADMAP | (new, see §5) |
| **Stage moderation (DisconnectParticipant)** | ⚠️ partial via JWT | needs explicit moderation API |

Phase G (drop-in IVS tools compat) is exactly the strategic gap. It's
documented but unbuilt — tracked as ROADMAP follow-ups, not in the open
hub queue.

---

## 4. websocket-gateway as a signaling/presence dependency

Read-only audit of `~/Projects/websocket-gateway/`:

- It's a **WebSocket pub/sub gateway** (NLB → ECS Fargate fleet → Redis
  pub/sub). NOT a streaming gateway.
- Its `lib/ivs-chat-stack.ts` builds an **AWS IVS Chat room** with a
  Lambda message-review handler that publishes approved chat messages
  to its Redis pub/sub. So websocket-gateway is currently **a consumer
  of AWS IVS Chat itself** — exactly the surface we're replacing.
- The interesting strategic question: when this repo ships an IVS Chat
  wire-compat WebSocket (Phase G6), websocket-gateway can switch its
  source from AWS IVS Chat to us, becoming a *consumer* of this repo
  rather than a sibling.

**Implication:** websocket-gateway is NOT a *prerequisite* for this
repo. It's a *future consumer* of our IVS Chat replacement. The
orchestrator's framing "you depend on websocket-gateway for signaling"
appears reversed in current code. This needs operator confirmation —
flagged as an open question in §7.

---

## 5. Net-new gap discovered: HLS Timed Metadata

Not in any phase of `ROADMAP.md`, but VNL `features/ads/AdOverlay.tsx`
binds to `IVSPlayer.PlayerEventType.TEXT_METADATA_CUE`. The IVS Player
fires that event when it sees ID3 timed metadata in the HLS stream.
VNL's ad-overlay feature is **stone-dead without this**.

For broadcast (channels) we need a way to inject ID3 metadata into the
ffmpeg HLS pipeline. For hangouts (Stages), the equivalent is IVS Chat
events with `eventName === 'ad_overlay'` — already covered if Phase G6
lands.

---

## 6. What stays in `distributed-core` vs. local

Reading `docs/proposals/distributed-core-integration/03-integration-architecture.md`,
the boundary is:

- **Goes to distributed-core**: cluster membership, channel ownership
  routing, leader election, distributed locks, failure detection.
- **Stays local (Redis or in-memory)**: channel metadata (name,
  streamKey, ingestUrl), recording metadata, mesh PipeTransport wire
  state, transient producer/consumer/router state inside mediasoup.

This boundary is well-documented but not actively tested — phase 2 of
the migration plan exercises it. No new audit finding here; the
existing migration plan is correct.

---

## 7. Open questions for operator

1. **websocket-gateway dependency direction.** The handoff#56 says
   we depend on it; the code says it depends on AWS IVS Chat (which
   we'd replace). Flip the framing? Or is there a future
   websocket-gateway service we DON'T see in the current repo?

2. **AWS SDK shim — repo split or in-repo?** F8 in the roadmap is
   "~1 day" — fine for a single-package npm publish (~500 LOC).
   But once Channels CRUD + Stages + Chat token issuance + the
   shim's own auth handling lands, it's likely 1500-3000 LOC and
   probably belongs in its own repo (per the spinoff rule:
   distinct release cadence, distinct consumer audience). RAISE A
   BLOCKER for operator scope review before claiming F8 — recorded as
   an open question, not a self-filed task.

3. **IVS feature-parity prioritization.** §2.1 lists 10 backend API
   verbs in active use. Only 3 are missing
   (DisconnectParticipant, CreateChatToken, SendEvent). Should we
   prioritize closing those 3 + the chat WebSocket (Phase G6) first,
   or go wider on Phase G/F shims?

4. **HLS Timed Metadata (§5)** — confirm this is in scope. It's
   net-new vs. the original roadmap.

---

## 8. Proposed strategic-aligned backlog

**Existing open tasks that stay aligned and don't need re-prioritizing:**

- **hub#131** (P2) — Switch distributed-core pin to published artifact.
  Still blocked on upstream publish. Aligned with hub#103 dep policy.
- **hub#133** (P4) — Surface dcore_* metrics in admin UI. Production-
  readiness; aligned (operator-during-incident-loop).
- **hub#132** (P4) — Tighten validate-pod-kill TTR after phase 1
  lands. Production-readiness; aligned.

**New tasks (filed under this audit):**

| # | Title | Pri | Bias | Est. LOC |
|---|---|---|---|---|
| 1 | IVS Chat wire-protocol compat: `/api/channels/:arn/chat` WS | P2 | IVS parity | ~200 |
| 2 | HLS Timed Metadata injection — ID3 tags + EMSG | P2 | IVS parity | ~150 |
| 3 | DisconnectParticipant + DisconnectUser admin endpoints | P3 | IVS parity | ~80 |
| 4 | Sustained-load script: 50 publishers × 500 viewers | P3 | scaling | ~200 |
| 5 | Recording retention worker (TTL-based GC) | P3 | prod-ready | ~150 |
| 6 | RS256 + JWKS auth (replace HS256) | P3 | prod-ready | ~150 |
| 7 | Web Broadcast SDK shim — finish `web-broadcast-shim/` | P3 | IVS parity | ~200 |
| 8 | Player SDK shim — finish `player-shim/` | P4 | IVS parity | ~150 |

8 new tasks. All explicitly bounded to the constitution's ≤200 LOC
rule. Tasks deferred to operator decision (filed as open questions in
§7, not tasks):

- AWS SDK shim repo (F8) — needs scope-review blocker.
- websocket-gateway dependency framing — needs clarification.

---

## Appendix A — Files read for this audit

- `/Users/dev/Projects/videonowandlater/web/package.json`
- `/Users/dev/Projects/videonowandlater/backend/package.json`
- `grep -r '@aws-sdk/client-ivs*' videonowandlater/backend/src` — IVS API enumeration
- `grep -r 'amazon-ivs-*' videonowandlater/web/src` — frontend SDK usage
- `/Users/dev/Projects/websocket-gateway/README.md`
- `/Users/dev/Projects/websocket-gateway/lib/ivs-chat-stack.ts`
- `ROADMAP.md` (this repo)
- `docs/proposals/distributed-core-integration/03-integration-architecture.md`

## Appendix B — Tasks filed by this audit

To be enumerated in the mark_task_done summary once filed.
