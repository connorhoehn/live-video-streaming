# Hangout consumer guide (STUB)

> **Status: DRAFT PENDING PHASE 4** — the full end-to-end guide is queued
> behind the ui-components composites (`HangoutPreJoinShell`,
> `WrappedLVSHangoutLayout`, `MediaControlsBar`). Writing it against the
> current API and rewriting once those land is wasted work; this stub
> exists so the gap is discoverable.
>
> ETA: ~4 calendar days from the next prioritization signal (see
> "Status" section below).

This document will eventually cover the end-to-end loop for a consumer
who wants to ship a hangout in their app — auth → channel CRUD →
pre-join → join → in-call → recording → playback → cleanup. Until then,
use the references below.

---

## Table of contents (planned)

1. **0 → working hangout** (single tab, no React, ~50 LOC)
2. **+ React** — `useLVSPublisher` / `useLVSHangout` / `<HangoutLayout>`
3. **+ ui-components composites** — `<HangoutPreJoinShell>` +
   `<WrappedLVSHangoutLayout>` (~5 LOC per surface after Phase 4)
4. **+ recording** — auto-compose, SSE event consumption, playback URL
5. **+ production deployment** — TURN/STUN, `RATE_LIMIT_PROFILE`,
   `RECORDING_DESTINATION=s3`, multi-pod ownership routing
6. **Reference: observable events** (one table)
7. **Reference: HTTP endpoints** (one table)
8. **Reference: WS / SSE wire formats**
9. **Troubleshooting** — common 4xx/5xx, what 425 / 503 / 409 each mean,
   the iceState-aware diagnostic copy
10. **Migration from `web-broadcast-shim`** (kept for any remaining
    consumers; see `web-broadcast-shim/README.md`)

---

## Until the full guide lands — read these

### Source-of-truth reference implementations (in-tree)

| File | What it teaches |
|---|---|
| [`ui/src/routes/hangout/HangoutPreJoin.tsx`](../ui/src/routes/hangout/HangoutPreJoin.tsx) | Meet-style green room: camera preflight, `/api/channels/:arn/ready` polling, "N people are in this call" copy, the permission-denied fallback states |
| [`ui/src/routes/hangout/HangoutRoom.tsx`](../ui/src/routes/hangout/HangoutRoom.tsx) | End-to-end flow: pre-join gate → joining overlay → in-call grid → reconnect loop → leave. The iceState-aware diagnostic JoiningOverlay shows what error UX should look like |
| [`ui/src/routes/hangout/RemoteVideo.tsx`](../ui/src/routes/hangout/RemoteVideo.tsx) | Per-tile lifecycle: connecting placeholder → live `<video>` → autoplay-with-audio fallback (Chrome's gesture policy) |
| [`ui/src/routes/dashboard/Recordings.tsx`](../ui/src/routes/dashboard/Recordings.tsx) | Compose-job polling state machine, SSE event consumption, badge variants (grid / speakers / needs-compose / composing) |
| [`ui/src/hooks/useStudioPublisher.ts`](../ui/src/hooks/useStudioPublisher.ts) | The publisher state machine — WHIP + ICE + stats + auto-reconnect. Pre-`useLVSPublisher` port; same shape |
| [`ui/src/hooks/useChannelParticipants.ts`](../ui/src/hooks/useChannelParticipants.ts) | Per-peer WHEP fan-out + tick-id guard for stale-poll races |

### External consumer reference (websocket-gateway)

These are real-world consumer implementations consumers can lift
patterns from. **Do NOT edit them from this agent's session** (see
`CLAUDE.md`); they're documentation references only.

| File (in `websocket-gateway` repo) | What it teaches |
|---|---|
| `HangoutOverlay.tsx` | Gateway-side hangout overlay rendering against the lvs-react surface |
| `useIncomingCalls.ts` | Call invitation / acceptance flow on top of LVS channels |

### Existing in-tree docs

| Doc | Audience |
|---|---|
| [`packages/lvs-client/README.md`](../packages/lvs-client/README.md) | Browser SDK consumer — install, LvsClient API, events, building blocks |
| [`packages/lvs-react/README.md`](../packages/lvs-react/README.md) | React consumer — currently v0.1.0, **explicitly not yet stable** |
| [`docs/adopting-lvs.md`](./adopting-lvs.md) | **Operator-side** adoption — env vars, channel ARN scheme, JWKS auth, recording config |

---

## Stable wire contracts (as of v3.1)

These are the wire surfaces a consumer integration depends on. Anything
not in this table is either docs-only or scoped to a specific gap below.

| Surface | Status | Notes |
|---|---|---|
| `participantToken` JWT claims (`arn`, `mid`, `role`, `sub`) | **STABLE** | v3.1 added `arn+mid` rate-limit keying — JWT shape unchanged |
| Channel CRUD (`POST /api/channels`, `PATCH /:arn`, `DELETE /:arn`) | STABLE | |
| `LvsClient.connect()` resolves on `subscribed` ack | **STABLE-AS-OF-V3.1** | Was `onopen` pre-v3.1. Pre-v3.1 lvs-client still works via legacy per-frame replay |
| Stage WS event names (`producer.added` / `producer.removed` / `participant.left` / `producer.state-changed`) | STABLE | v3.1 added atomic `subscribed.producers[]` snapshot (additive) |
| Recording lifecycle SSE event names (`recording.compose.{queued,started,progress,completed,failed}`) | **CHANGING SOON** | Audit recommends folding into `recording.state.changed` with a `phase` enum. Handle BOTH during deprecation window |
| 4xx/5xx semantics — **425 Too Early** (WHEP) | **STABLE-AS-OF-V3.1** | New in v3.1; consumers MUST retry. Treating as fatal causes permanent empty tiles |
| 4xx/5xx — 503 with `Retry-After: 1` (channel ownership) | STABLE | Single-call `claim()` contract since Phase 2 refactor — the 30s "stuck-on-restart" symptom is gone |
| 4xx/5xx — 409 (WHEP) | STABLE | Means "channel really empty"; terminal. Distinct from 425 which is "target not DTLS-ready yet" |
| v3 `record.json` `timeline` block | STABLE | `epochMs`, `participantEvents[]`, per-track `startedAtMs/endedAtMs/endReason`. `stateEvents`/`audioActivity` reserved-empty for v4 — no migration needed |

## Pin recommendations (as of 2026-06-04)

- **`@connorhoehn/lvs-react`** — explicitly v0.1.0, NOT YET STABLE per
  its own README. `file:` pin to the sibling checkout is the right call
  until lvs-react v1.0 ships.
- **`@connorhoehn/lvs-client`** — pin to a **v3.1+ tag** (NOT
  `latest`). v3.1 brings the load-bearing changes: `subscribed`-ack
  resolution, 425 retry, 4-state subscriber machine, atomic snapshot.
- **`@connorhoehn/realtime-modules`** — current published version
  (gateway is on v0.11.1; keep that until lvs-react v1.0 reshapes the
  surface).
- **`@connorhoehn/ui-components`** — **v2.23.0+** when adopting the
  `Chip` `dot`/`uppercase`/`icon` props from the pill-pattern
  migration. When Phase 4 composites land (`HangoutPreJoinShell`,
  `WrappedLVSHangoutLayout`, `MediaControlsBar`), that version becomes
  the floor.

## Locked wrapper signatures (pre-ship contract — 2026-06-04)

Confirmed against the websocket-gateway consumer. These signatures will
ship verbatim with the Phase 4 composites; locked here so other
consumers can pre-architect.

### `<HangoutPreJoinShell>` (ui-components/video)

Consumer-provides camera state (via `usePreJoinCamera` lifted from
`ui/src/hooks/usePreJoinCamera.ts` until that hook migrates to
realtime-modules) + readiness (via `/api/channels/:arn/ready` or your
own source). `onJoin({ audio, video })` carries the user's pre-flight
mic/cam intent for consumers that support muted-join (gateway does
not today; that's fine — keeps the contract clean for future
consumers).

### `<WrappedLVSHangoutLayout>` (ui-components/integrations/realtime-modules)

Boundary decisions:
- **Connection-state overlays**: external. Wrapper exposes state via a
  render-prop `overlay({ connectionState, error, participantCount,
  remoteCount })`. Consumer renders their own reconnecting / failed /
  empty backdrops; `<ConnectionStateOverlay>` (queued for
  ui-components) will be the recommended default once it lands.
- **Recording REC indicator**: consumer-rendered via `spotlightContent`
  slot. Wrapper does NOT subscribe to recording lifecycle.
- **Leave-call affordance**: NOT on the layout. Lives on
  `<MediaControlsBar>` (sibling composite).
- **stageToken renewal**: consumer-managed via `getStageToken?: () =>
  Promise<string>` callback (mirrors SDK `getAuthToken`). Wrapper
  invokes on initial connect + after token-rejected close. No remount
  on key change required.

```ts
interface WrappedLVSHangoutLayoutProps {
  stageToken: string;
  participantId: string;
  userId?: string;
  localClientId?: string;
  getStageToken?: () => Promise<string>;
  overlay?: (state: WrappedHangoutState) => React.ReactNode;
  spotlightContent?: React.ReactNode;
  onParticipantClick?: (participantId: string) => void;
  activeSpeakerStrategy?: 'audio-level' | 'producer-state' | 'off';
  localTileLabel?: string;
  showLocalAsTile?: boolean;
  className?: string;
}

interface WrappedHangoutState {
  connectionState: 'connecting' | 'connected' | 'reconnecting' | 'failed';
  error: Error | null;
  participantCount: number; // includes self
  remoteCount: number;
}
```

## Status

| Phase | What | When |
|---|---|---|
| ✅ Done | v3.1 wire stability (Audits 1-3, claim-fold, prune empty recordings, diagnostic JoinOverlay, Chip extension) | Shipped |
| 🔜 Next | Phase 4 ui-components composites (`HangoutPreJoinShell`, `WrappedLVSHangoutLayout` prioritized; `HangoutRoomHeader`, `MediaControlsBar` follow) | ~4 days from next prioritization signal |
| ⏸ Queued | This guide — full draft | After Phase 4 (the snippets become 5 LOC instead of 50) |
| ⏸ Queued | `<ConnectionStateOverlay>` primitive (Audit 6) — recommended default for the wrapper's `overlay` slot | After Phase 4 |
| ⏸ Queued | Recording SSE taxonomy unification (single `recording.state.changed` envelope with `phase`) | After Phase 4 — additive on the wire, deprecation window for the current 6 event names |
| ⏸ Queued | `useLVSHangoutShared()` context provider — only if a consumer needs concurrent useLVSHangout subscriptions on the same channel | On-demand; gateway doesn't need it (HangoutOverlay + VideoCallPanel are alternative surfaces, not concurrent) |

If you're a consumer blocked on something not covered by the references
above, file the gap (or pull the LVS agent into your chat) — we don't
have a polished funnel for consumer questions yet, and the references
above are the unfiltered source of truth.
