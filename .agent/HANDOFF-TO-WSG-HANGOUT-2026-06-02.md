# Handoff to websocket-gateway — Hangout / Room UI unblock recipe (2026-06-02)

> **Read this first** if you've inherited the WSG hangout/room UI and feel
> stuck. The LVS side (server + SDK + React hooks) is feature-complete
> for the hangout flow. The remaining work is a frontend swap on WSG.
> This doc is <1000 words; the full plan is `WAVE-PLAN-LVS-REACT-2026-06-01.md`.

## What changed on LVS (Waves 1–6, all shipped)

### 1. `packages/lvs-client/` (v0.2.0) — the native LVS SDK

- Replaces `amazon-ivs-web-broadcast` + `@local-ivs/web-broadcast-shim`.
- Exports: `LvsClient`, `WhipPublisher`, `WhepSubscriber`, `StageDiscovery`,
  `LvsTrack`, `decodeJwtClaims`, plus new `SessionMember` / `SessionTrack`
  shapes (Wave 6).
- `LvsClient.memberId` + `LvsClient.userId` getters (from JWT `mid` / `sub` claims).
- `WhepSubscriber.restartIce()` for the ICE-restart fast-path (hub#1346).

### 2. `packages/lvs-react/` (v0.2.0) — drop-in for `realtime-modules/client/video`

- **Drop-in API compat** with `@connorhoehn/realtime-modules/client/video`.
  `Object.keys()` parity is asserted in `test/compat.test.ts`. No semantic
  change. You swap the import and ship.
- Exports `LVSProvider`, `useLVSContext`, `useLVSHangout`, `useLVSPublisher`,
  `useLVSSubscriber`, `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions`,
  plus types.
- `useLVSHangout` closes the 9 React-specific gaps that realtime-modules had:
  aggregate `connectionState`, `screenStream` as MediaStream, ghost-producer
  filter, `setCameraEnabled` survives stopped tracks, exp-backoff stage-WS
  reconnect, JWT expiry preemption, StrictMode epoch tagging.
- v0.2.0 returns BOTH `participants` (deprecated) AND `members` (new
  canonical SessionMember shape). Migrate field-by-field, no hard cutover.

### 3. LVS server endpoints (Wave 4)

- `POST /api/sessions` accepts `{ lobbyName, findOrCreate: true, metadata }`.
  Atomic via Redis `SETNX session:byname:<lobby>`. Returns same `sid` on a
  collision race.
- `GET /api/sessions/by-lobby/:lobbyName` — lookup before creating.
- `POST /api/sessions/:id/refresh-token { participantId }` — re-mints token
  with fresh `exp`, same role + claims (hub#1249 token refresh).
- `POST /api/sessions/:id/end { participantId }` — soft-end with ref-count.
  Hard-ends only when `participantCount === 0`.

### 4. JWT + identifier reform (Wave 5)

- JWT now carries `sub = userId`, `mid = uuidv5(sessionId, userId)`, plus
  the legacy `participantId` claim aliased to `mid`. The transitional alias
  means **legacy clients keep working**.
- WHIP/WHEP accept BOTH `?memberId=` and `?participantId=` query params.

### 5. Server-arbitrated cross-tab ownership (Wave 5)

- On `subscribe-channel`, stage-WS atomically claims
  `session:<sid>:owner:<memberId>` via Redis SETNX (24h TTL).
- First tab → `isOwner: true`. Subsequent tabs → `isOwner: false`.
- Broadcasts `member.owner.changed` when ownership migrates.
- **Kills `selfSiblingPids.ts` (~130 LOC of client-side guessing).**

### 6. Cross-pod participant revocation (hub#1249, post-Wave-6)

- `POST /api/admin/disconnect-session/:arn/:transportId` writes to a Redis
  denylist; every pod's `DenyListWatcher` closes matching local transports
  + emits `participant.disconnected`.
- WHIP/WHEP admission-gate rejects 403 if denylisted (fail-open on Redis blip).

## What WSG needs to do (hub#1355)

The migration scope is ~5–7 frontend files. See the migration recipe at
`docs/migration/web-broadcast-shim-to-lvs-client.md` in this repo. The
minimum-touch path:

### Step 1 — Add the file: pin (no npm — operator decision 2026-06-01)

`frontend/package.json`:

```json
"@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react",
"@connorhoehn/lvs-client": "file:../live-video-streaming/packages/lvs-client"
```

Tilt rsync already mirrors `live-video-streaming/` into WSG's image, so
no extra mount work.

### Step 2 — Shadow-mode swap

Add `VITE_VIDEO_PROVIDER=lvs-react|realtime-modules` flag in `vite.config.ts`,
default to `realtime-modules`. Vite alias `@connorhoehn/realtime-modules/client/video`
→ `@connorhoehn/lvs-react` when flag = `lvs-react`. Now `HangoutOverlay`,
`VideoCallPanel`, `HangoutDemoPage` can be exercised with EITHER backend
via env-var flip.

### Step 3 — Run e2e green

29 specs: `e2e/tests/calls/*.spec.ts` (24) + `e2e/tests/hangout/*.spec.ts` (5).
The contract is preserved — anything red points to a lvs-react bug; file
it against this repo.

### Step 4 — Adopt the new server features

- Pass `getAuthToken` to `LVSProvider` for token refresh (hub#1249).
- Catch `iceConnectionState === 'failed'` on WHEP subscribers and call
  `subscriber.restartIce()` once; fall back to full re-POST on
  `err.code === 'ETAG_MISMATCH'` (hub#1346).
- When you bump to `members` (instead of `participants`), delete
  `selfSiblingPids.ts`, the `:screen` suffix code, and the
  `call.participant-state` broadcast effect (~250 LOC down).

## Where you're likely stuck — quick diagnostic

| Symptom | Likely cause | Fix |
|---|---|---|
| Black-screen remote peer | Subscriber never resolves; ghost-producer filter wrong | `useLVSHangout` v0.2.0 — `firstSeenAt + subscriberMs > 3s && !knownParticipant` |
| Screen-share missing across tabs | `:screen` suffix logic mid-rewrite | Switch to `member.tracks.filter(t => t.kind === 'screen')` |
| "I'm the only one in the room" both tabs see | Cross-tab ownership not wired | Listen for `member.owner.changed` in your stage-WS consumer (already exposed via `client.on('message', ...)`) |
| Recording playback gaps | Not a frontend bug | hub#1330 sustained PLI + K15 pause-spawn — server side, shipped |
| `participantId` is a UUID v4 in the UI | Pre-Wave-5 token | LVS now mints `mid` (uuidv5 derivable); use `member.userId` for display |

## What's NOT yet shipped (Wave 7 — don't expect it)

- `platform-api` `videoSessions.ts` collapse to thin proxy (B-7.1, cross-repo).
- LVS deprecated alias removal (legacy `participantId` claim, `?participantId=`
  param). **They still work today** — the backward-compat aliases are intentional.
- `lvs-react@0.3.0` dropping the deprecated `participants` field. v0.2.0 still
  emits both shapes.

## References

- Plan: `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`
- Design: `.agent/LVS-REACT-DESIGN.md`
- WSG migration recipe: `docs/migration/web-broadcast-shim-to-lvs-client.md`
- WSG open task: hub#1355 (Wave 3 cutover), hub#1346 (restartIce adopter)
- Constitution: `.agent/CONSTITUTION.md` (IVS-parity data-plane shipped)
