# Multi-Wave Plan — `@connorhoehn/lvs-react` Migration

**Authored**: 2026-06-01 from five parallel research streams.

**Mandate**: Close two structural seams identified in the WSG architecture audit (handoffs read on 2026-06-01):

1. **Parallel-implementation seam** — `realtime-modules/src/client/video/*` (3,704 LOC) is a parallel implementation of `packages/lvs-client/` (the LVS-native SDK). Same protocol, two repos, two release cadences. Every WHIP/WHEP/stage-WS bug requires deciding "is this the realtime-modules layer's fault or the SFU's?"
2. **FSM-coordination seam** — three independent state machines (gateway `CallService`, platform-api `videoSessions`, SFU producers) coordinated only by the FE composing them post-hoc. Four identifier namespaces (`clientId` / `userId` / `participantId` / `sessionId`) with no canonical mapping. Five places that store call state.

Either alone is half the value; both together are the load-bearing move.

## Research synthesis (the five reports)

1. **Surface map (Agent 1):** Only `useLVSHangout` is the meaningful consumer surface — used 3 times in WSG (`HangoutOverlay`, `VideoCallPanel`, `HangoutDemoPage`). `useLVSPublisher`/`useLVSSubscriber`/`useLVSRecordings`/`useLVSHlsPlayer`/`useLiveCaptions` have **zero direct gateway consumers**. `LvsClient` from `packages/lvs-client/` covers ~70% of the capability surface. The 9 specific gaps are React-shaped concerns (aggregate `connectionState`, `screenStream` MediaStream wrapper, `firstSeenAt`/`subscriberMs` ghost-producer fields, `setCameraEnabled` with `replaceTrack` survival, `'waiting-for-producer'` distinct from network failure, exp-backoff stage-WS reconnect, JWT expiry preemption, StrictMode epoch tagging, normalized stats stream).

2. **Session-owner gap (Agent 2):** Current `/api/sessions` (180 LOC) is a thin alias over `channelStore` — a "session" is just a channel with a derived response shape. No `sessionStore` service, no `session:*` Redis namespace, no participant registry, no `findOrCreate` by lobby name, no refresh-token endpoint, no ref-counted soft-end. **The single biggest cleanup is introducing a `sessionStore` service** that owns `session:<sid>` HASH + `session:byname:<lobbyName>` index + `session:<sid>:participants` SET; everything else falls out.

3. **Phasing (Agent 3):** 7 phases, reversibility-first. Phases 1-6 are all reversible via env-var flip or single-repo revert. Phase 7 is the only one-way door. Shadow-mode pattern (dual install + flag-gating) throughout. No-regression e2e set = 24 specs in `e2e/tests/calls/` + 5 in `e2e/tests/hangout/` — these are the contract.

4. **Identifier scheme (Agent 4):** `userId` (Cognito sub) + `memberId` (deterministic `uuidv5(sessionId, userId)`) replace all four namespaces. Cross-tab dedup becomes server-arbitrated via Redis `SETNX session:<sid>:owner:<memberId>` — kills `selfSiblingPids.ts` (~130 LOC of client-side guessing). Screen-share becomes a `kind=screen` track on the same `memberId`, not a `${pid}:screen` string suffix.

5. **PR sequence (Agent 5):** 8 PRs across 4 repos. LVS-only PRs land first (no cross-repo coordination). Publish to **npm** (not SHA-pin — SHA pins broke twice already). Drop-in compatibility constraint = PR6 collapses from a multi-day refactor to a vite alias + 8-file sed. **OrgIQ is not on this machine — skip coordination this cycle.**

## Productive tension between agents → resolution

Agents 1, 3, 5 want **drop-in compatibility** (preserve current API shape; minimize WSG churn). Agent 4 wants **identifier reform** (kill the 4-namespace problem now; no backward compat).

**Both are right — they're sequential, not parallel.**

- **Track A** ships first: drop-in `@connorhoehn/lvs-react` that wraps `LvsClient` with the EXACT public shape WSG consumes today. No semantic API change. Closes the parallel-implementation seam.
- **Track B** ships second: canonical session owner + identifier reform. Now there's **one** SDK to refactor against in WSG (lvs-react), not two. Closes the FSM-coordination seam.

Doing them concurrently would make every Track B commit a 4-repo lockstep change — exactly the problem we're solving.

## Wave structure

Seven waves across two tracks. Wave 1 starts immediately (LVS-only, full autonomy). Track B waves are gated on Track A completion + soak.

| Wave | Track | Focus | Sessions | Status |
|------|-------|-------|----------|--------|
| **1** | A | Bootstrap `packages/lvs-react/` (drop-in parity, unpublished) | 1-2 | ⏳ next |
| **2** | A | Publish `lvs-react@0.1.0` + handoff WSG shadow adoption | 1 | ⏸ gated on 1 |
| **3** | A | WSG cutover (flag default flip) + delete `realtime-modules/client/video` | 1-2 (mostly handoffs) | ⏸ gated on 2 + soak |
| **4** | B | Introduce `sessionStore` + `findOrCreate` + `refresh-token` (additive) | 1-2 | ⏸ gated on 3 |
| **5** | B | JWT shape + dual-emission (server-first identifier reform) | 1-2 | ⏸ gated on 4 |
| **6** | B | `lvs-react@0.2.0` with new `SessionMember`/`SessionTrack` shape; WSG consumes | 1-2 (mostly handoffs) | ⏸ gated on 5 + soak |
| **7** | B | platform-api collapse + remove deprecated aliases + final cleanup | 1 | ⏸ gated on 6 |

**Stop boundaries** — each is a stable shippable state:
- After Wave 2: lvs-react published, no consumer (low value but reversible)
- **After Wave 3: parallel-implementation seam closed — Track A's value is captured here. If we never ship Track B, we have meaningfully reduced the bug surface.**
- After Wave 6: identifier mess gone in WSG; `selfSiblingPids` deleted
- After Wave 7: full plan complete; both seams closed

---

## Wave 1 — Bootstrap `packages/lvs-react/` (drop-in parity, unpublished)

**Goal**: Land a `packages/lvs-react/` package inside this repo with the *exact* public API surface of `realtime-modules/src/client/video/` (same exports, same prop names, same return field names). Implementation wraps `LvsClient`. Marked `"private": true` so nothing consumes it yet. **Reversibility: trivial — `git rm -r packages/lvs-react/`.**

**Critical design constraint** (Agent 5): lvs-react MUST be import-compatible with `@connorhoehn/realtime-modules/client/video`. **No semantic API change in Track A.**

### A-1.1 — Scaffold package skeleton
- **Ship**: `packages/lvs-react/package.json` (name=`@connorhoehn/lvs-react`, version=`0.1.0`, `"private": true`, ESM-only, Node ≥20, peerDep on `react@>=18`), `README.md`, `CHANGELOG.md`, `tsconfig.json`, `src/index.ts` empty barrel, `src/index.d.ts` empty.
- **Done when**: `npm install` in the package dir succeeds; `node -e "require('./packages/lvs-react/src/index.js')"` boot-checks (after we add an export).

### A-1.2 — Mirror the public-export surface verbatim
- **Source of truth**: `realtime-modules/src/client/video/index.ts` exports (Agent 1's surface inventory: `LVSProvider`, `useLVSContext`, `useSafeLVSContext`, `resolveLVSConfig`, `LVSConfig`, `LVSLog`, `LogLevel`, `useLVSHangout`, `HangoutParticipant`, `RemoteParticipant`, `HangoutConnectionState`, `UseLVSHangoutOptions`, `UseLVSHangoutResult`, `useLVSPublisher`, `useLVSSubscriber`, `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions`, `decodeArn`, `decodeJwt`, `whipPublish`, `whepPublish`, `fetchIceServers`, `LVSApiError`, `waitForIceGather`, `formatBitrate`, `classifyNetQ`, `NetQuality`).
- **Ship**: `src/index.ts` re-exports all the symbols. Empty `.tsx`/`.ts` files per hook with TODO stubs typed to match the realtime-modules signatures.
- **Done when**: `tsc --noEmit` on a synthetic consumer that imports every symbol succeeds.

### A-1.3 — Implement `LVSProvider` + context
- **Ship**: `src/LVSProvider.tsx` with `{ baseUrl, getAuthToken, log? }` props. Lazy-constructs an `LvsClient` per call to `useLVSContext`. `useSafeLVSContext` returns `null` outside a provider.
- **Test**: `test/LVSProvider.test.tsx` — renders, hook returns config, missing provider behavior.

### A-1.4 — Implement `useLVSHangout` (the load-bearing 3-consumer hook)
- **Ship**: `src/useLVSHangout.ts` wrapping `LvsClient` from `packages/lvs-client/`. Match the contract from Agent 1's audit exactly:
  - Options: `{ stageToken, participantId, userId, media?, baseUrl?, getAuthToken? }`
  - Returns: `{ participants, isJoined, isScreenSharing, isCameraEnabled, error, connectionState, toggleMute, toggleCamera, enableCamera, disableCamera, setCameraEnabled, startScreenShare, stopScreenShare, leave }`
- **Close the 9 gaps Agent 1 named**:
  1. Aggregate `connectionState` (`'idle'|'connecting'|'connected'|'reconnecting'|'failed'`) derived from publisher PC state + each subscriber PC's state.
  2. `screenStream` as a `MediaStream` wrapper (LvsClient exposes `LvsTrack` only).
  3. `firstSeenAt` + `subscriberMs` per remote participant (computed in hook layer, ticker at 1Hz).
  4. `setCameraEnabled(on)` with `replaceTrack` fallback for stopped tracks. (Adds a small surface to LvsClient: `LvsClient.replaceCameraTrack(kind, MediaStreamTrack)` — preferred to private-access.)
  5. `'waiting-for-producer'` distinct from network failure (per-subscriber retry budget).
  6. Exponential backoff stage-WS reconnect ladder capped at 10s.
  7. JWT expiry preemption — warn at `<60s`, throw at `<=0s`.
  8. StrictMode epoch tagging via `effectEpochRef`.
  9. Ghost-producer filter — `firstSeenAt + subscriberMs > 3s && !knownParticipant`.
- **Test**: `test/useLVSHangout.test.tsx` covering each gap.
- **Done when**: A synthetic test renders `useLVSHangout` against a mocked `LvsClient`, exercises connect/publish/screen-share/leave, asserts return-shape parity with realtime-modules.

### A-1.5 — Implement remaining low-consumer hooks (best-effort, parity-only)
- **Ship**: thin wrappers for `useLVSPublisher`, `useLVSSubscriber`, `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions`. Marked as deprecated-in-favor-of-LvsClient-direct in JSDoc. **Zero gateway consumers** today so parity is light-touch — re-export the underlying lvs-client methods where they cover, leave stubs that throw `"hook not implemented in v0.1 — use LvsClient directly or file an issue"` for the parts that don't.
- **Done when**: Imports resolve; minimal smoke tests pass.

### A-1.6 — Drop-in compatibility verification
- **Ship**: `test/compat.test.ts` that imports BOTH `@connorhoehn/realtime-modules/client/video` (if available) AND `@connorhoehn/lvs-react`, walks `Object.keys()`, asserts identical exports + signatures. Skips gracefully if realtime-modules not present locally.
- **Done when**: Test passes against a local realtime-modules clone OR skips with a clear log line.

### A-1.7 — Design doc
- **Ship**: `.agent/LVS-REACT-DESIGN.md` capturing the contract, the 9 gaps, the JWT/cross-tab/identifier story (forward-looking to Track B), and the rationale for the drop-in-compatibility constraint.
- **Done when**: Future-me can read it cold and execute Wave 2+ without re-reading all 5 research reports.

**Wave 1 gate to Wave 2**: All 7 items shipped. lvs-react boot-check clean. Tests green. Design doc landed.

---

## Wave 2 — Tag `lvs-react@0.1.0` ready + handoff WSG shadow adoption (LOCAL, NO NPM)

**Goal**: Mark `@connorhoehn/lvs-react@0.1.0` consumable via `file:` pin (no npm — this project is local-only per operator decision 2026-06-01). File handoff to websocket-gateway to add it as a parallel dep using the existing `file:../live-video-streaming/packages/lvs-react` pattern (mirrors the historical `web-broadcast-shim` pin shape). **Reversibility: revert the WSG dep + import alias; lvs-react stays in the SFU repo unconsumed.**

### A-2.1 — Package metadata for local consumption
- **Ship**: `package.json` stays `"private": true` (never to npm). Description / repository.directory clean. CHANGELOG `0.1.0` dated 2026-06-02.
- **Done when**: `npm install @connorhoehn/lvs-react --no-save` from a sibling directory (using `file:` pin) succeeds.

### A-2.2 — *(intentionally omitted — no npm publish)*
This sub-step was "publish to npm". The operator confirmed there is no npm publishing for this project; consumers pin via `file:` paths instead. Skipped.

### A-2.3 — Handoff to websocket-gateway
- **Ship**: handoff via `mcp__agent-hub__create_handoff` to `websocket-gateway` with subject `"@connorhoehn/lvs-react@0.1.0 ready for file: pin shadow adoption"`. Includes:
  - The drop-in-compatibility guarantee + verification recipe (`Object.keys()` diff).
  - Exact `frontend/package.json` edit: `"@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"`.
  - The shadow-mode pattern: add `@connorhoehn/lvs-react` as a parallel dep, add `VITE_VIDEO_PROVIDER=lvs-react|realtime-modules` flag in `vite.config.ts`, default to `realtime-modules` (no behavioral change). Vite alias `@connorhoehn/realtime-modules/client/video` → `@connorhoehn/lvs-react` when flag = `lvs-react`.
  - The acceptance test set: all 29 specs from `e2e/tests/{calls,hangout}/` must pass with `VITE_VIDEO_PROVIDER=lvs-react`.
  - Tilt rsync note: lvs-react ships as part of the SFU repo, so the existing Tilt rsync that mirrors `live-video-streaming/` already covers it.
- **Done when**: Handoff filed.

### A-2.4 — CHANGELOG entry on this repo
- **Ship**: `packages/lvs-react/CHANGELOG.md` `0.1.0` entry dated; root `ROADMAP.md` updated to reflect Phase H1.5 (lvs-react ships).
- **Done when**: Committed.

**Wave 2 gate to Wave 3**: Handoff filed + WSG agent acknowledges + lvs-react boot-check / compat test green.

---

## Wave 3 — WSG cutover + delete `realtime-modules/client/video`

**Goal**: WSG flips `VITE_VIDEO_PROVIDER=lvs-react` as the default. After 1-week soak with zero rollbacks, delete `realtime-modules/src/client/video/*`. Closes the parallel-implementation seam permanently.

**Reversibility**: Until A-3.4 (the realtime-modules delete), every step is env-var-flippable. A-3.4 is the one-way door — but the `v0.11.1` GitHub tag stays installable as the rollback artifact.

### A-3.1 — WSG runs full e2e with flag ON (cross-repo)
- **Ship**: handoff to websocket-gateway: "run `e2e/tests/calls/` + `e2e/tests/hangout/` (29 specs) with `VITE_VIDEO_PROVIDER=lvs-react`. Report green/red list."
- **Done when**: Handoff response with results. If red, file follow-up bug-fix tasks against `packages/lvs-react/`.

### A-3.2 — WSG dev soak (1 week)
- **Ship**: WSG dev environment defaults `VITE_VIDEO_PROVIDER=lvs-react` for 7 calendar days. Single env-var rollback available.
- **Done when**: 7 days clean; zero rollbacks.

### A-3.3 — WSG production-default flip
- **Ship**: handoff to websocket-gateway: "default `VITE_VIDEO_PROVIDER=lvs-react` in production build; delete the flag from `vite.config.ts`; remove all `@connorhoehn/realtime-modules/client/video` import sites (keep the `realtime-modules` package pin — gateway uses 8 other subpaths)."
- **Done when**: Handoff response confirms cutover; `grep -r "@connorhoehn/realtime-modules/client/video" frontend/src` returns 0 hits.

### A-3.4 — Delete `realtime-modules/src/client/video/*` (the one-way door)
- **Ship**: handoff to realtime-modules: "delete `src/client/video/` subtree (3,704 LOC), ship `v0.12.0` with `client/video` subpath export removed, keep `v0.11.1` tag installable as rollback artifact."
- **Done when**: realtime-modules v0.12.0 published; `grep -r "client/video" realtime-modules/src` returns 0 hits.

### A-3.5 — Track A retrospective
- **Ship**: append to `.agent/LVS-REACT-DESIGN.md` a "Track A complete (2026-XX-XX)" section with the actual timeline, gotchas, and a green-light for Track B.
- **Done when**: Doc updated.

**Wave 3 gate to Wave 4**: realtime-modules v0.12.0 published + 1-week prod-equivalent soak after A-3.3. **Track A done. Half the value captured.**

---

## Wave 4 — Introduce `sessionStore` + `findOrCreate` + `refresh-token` (additive)

**Goal**: Add the missing capabilities to LVS's `/api/sessions` so it can become the canonical session owner. **Additive only** — existing routes unchanged so existing consumers (platform-api shim, gateway WSG calls) keep working.

**Reversibility**: Revert the LVS commit. Existing routes intact.

### B-4.1 — `sessionStore` service
- **Ship**: `src/services/sessionStore.js` with the schema from Agent 2's audit:
  - `session:<sid>` HASH `{ sid (=arn), lobbyName, createdAt, lastActiveAt, expiresAt, creatorId, participantCount, status, metadata }`
  - `session:byname:<lobbyName>` STRING → `<sid>` (EX = idleTtl)
  - `session:<sid>:participants` SET of memberId (TTL refreshed on activity)
  - `session:<sid>:p:<pid>` HASH `{ identity, role, joinedAt, lastRefreshAt }`
- **Test**: `test/services/sessionStore.test.js`.

### B-4.2 — Wire `sessionStore` into existing endpoints
- **Ship**: `POST /api/sessions` writes through `sessionStore` (on top of `channelStore.create`). `POST /:id/join` registers participant in `session:<sid>:participants`. `POST /:id/end` decrements + soft-ends (`participantCount > 0` → ignore; `=== 0` → write tombstone).
- **Test**: Update `test/api/sessions/sessions.test.js` to verify dual-write.

### B-4.3 — `GET /api/sessions/by-lobby/:lobbyName` + `findOrCreate` semantics
- **Ship**: New route. `POST /api/sessions { lobbyName, findOrCreate: true }` looks up `session:byname:<lobbyName>` atomically (`SET NX EX <idleTtl>`). If hit, return existing session; if miss, create + write index.
- **Test**: Lobby-name collision race test (concurrent finds resolve to same sid).

### B-4.4 — `POST /api/sessions/:id/refresh-token { participantId }`
- **Ship**: Verifies `participantId ∈ session:<sid>:participants`. Re-mints token with same role + claims, fresh `exp`. Increments `lastRefreshAt`.
- **Test**: Refresh happy path + 404 on unknown participant + 410 on ended session.

### B-4.5 — ChannelReaper piggyback on `sessionStore`
- **Ship**: Update `src/workers/channel-reaper.js` to consult `sessionStore.read(arn)` first. If session has `lastActiveAt > now - idleTtl` OR `participantCount > 0`, skip reap.
- **Test**: Reaper does NOT delete a channel with live session participants; DOES delete idle ones.

### B-4.6 — Integration test against gateway e2e
- **Ship**: Run WSG's `pre-created-hangout-join.spec.ts`, `late-join.spec.ts`, `refresh-mid-call.spec.ts` against the upgraded LVS. Confirm no regression. (Cross-repo handoff or local dual-run.)
- **Done when**: All three specs green.

**Wave 4 gate to Wave 5**: All routes shipped, tests green, no regression in existing e2e.

---

## Wave 5 — JWT shape + dual-emission (server-first identifier reform)

**Goal**: Introduce the new identifier scheme (Agent 4's plan) on the server side, with backward-compat aliases. JWT carries both old `participantId` + new `mid` claims; stage-WS emits both `participant.*` and `member.*` frames; WHIP/WHEP accepts both query-param shapes. **Reversibility**: revert the LVS commit; aliases keep existing clients working.

### B-5.1 — JWT claims (`sub` + `mid`)
- **Ship**: `src/auth/participantTokens.js` mints tokens with `sub = userId` + `mid = uuidv5(sessionId, userId)` + the existing `participantId` claim as a transitional alias = `mid`.
- **Test**: Verify both claims present, JWKS verifies, `mid` is deterministic.

### B-5.2 — `roomManager` accepts both keys
- **Ship**: Internal participant lookups key on `memberId`; URL params accept `?memberId=` AND `?participantId=` (alias).
- **Test**: WHIP/WHEP work with either param.

### B-5.3 — Dual-emission stage-WS frames
- **Ship**: `src/ws/streamEvents.js` emits both `producer.added` (legacy) AND `producer.added.v2` carrying `{memberId, userId, trackId, kind}`. Same for `producer.removed`, `participant.left` → `member.left`.
- **Test**: A subscriber consumes both shapes; replay buffer carries both.

### B-5.4 — Server-arbitrated cross-tab ownership
- **Ship**: `src/ws/stageWsServer.js` on `subscribe-channel`, atomically claims `session:<sid>:owner:<memberId>` (SET NX EX <ttl>). First tab wins; subsequent tabs receive `isOwner: false`. Broadcast `member.owner.changed` if ownership migrates.
- **Test**: Two tabs of same userId; verify exactly one isOwner.

### B-5.5 — Acceptance against WSG e2e
- **Ship**: Run WSG e2e against the upgraded LVS with no WSG-side changes. **All 29 specs must pass** because of the backward-compat aliases.
- **Done when**: 29/29 green.

**Wave 5 gate to Wave 6**: Identifier reform shipped server-side; aliases prove no regression.

---

## Wave 6 — `lvs-react@0.2.0` with `SessionMember`/`SessionTrack`; WSG consumes

**Goal**: Bump `@connorhoehn/lvs-react` to v0.2.0 with the new shape. WSG bumps the pin and deletes `selfSiblingPids`, `remoteParticipantState`, the `:screen` suffix code, the `call.participant-state` broadcast.

**Reversibility**: pin back to `lvs-react@0.1.x` (the v0.1 shape still works because Wave 5's dual-emission means clients can speak the old protocol).

### B-6.1 — `LvsClient` adds `SessionMember`/`SessionTrack`
- **Ship**: `packages/lvs-client/` adds the new types. `LvsParticipant` stays as a deprecated alias. Hooks read both `mid` and `participantId` from JWT; prefer `mid` when present.
- **Test**: Unit tests for the new types + backward-compat with v0.2 JWTs.

### B-6.2 — `lvs-react@0.2.0` exposes new + old shapes
- **Ship**: `useLVSHangout` returns BOTH `participants` (deprecated, current shape) AND `members` (new shape). Consumers can migrate field-by-field.
- **Test**: Snapshot test for both return shapes.

### B-6.3 — Publish `lvs-react@0.2.0`
- **Ship**: npm publish. CHANGELOG entry calling out the additive new shape + the deprecation timeline for v0.3.0.
- **Done when**: `npm install @connorhoehn/lvs-react@0.2.0` succeeds.

### B-6.4 — Handoff WSG to consume new shape
- **Ship**: handoff to websocket-gateway: "bump `@connorhoehn/lvs-react` to `0.2.0`. In `HangoutOverlay.tsx`, swap `participants` reads for `members`. Delete `selfSiblingPids.ts` (~130 LOC). Delete `remoteParticipantState` map. Delete `:screen` suffix code (search for `endsWith(':screen')`). Delete the `call.participant-state` broadcast effect (~50 LOC). Filter to `members.filter(m => !m.isSelf || m.isOwner)`."
- **Done when**: WSG PR landed; `selfSiblingPids.ts` deleted; HangoutOverlay LOC down ~250.

### B-6.5 — Soak (1 week)
- **Ship**: WSG runs full e2e + dev soak.
- **Done when**: Clean for 7 days.

**Wave 6 gate to Wave 7**: WSG on new shape; `selfSiblingPids` gone; e2e green.

---

## Wave 7 — platform-api collapse + remove deprecated aliases + final cleanup

**Goal**: platform-api `videoSessions.ts` becomes a thin proxy to LVS `/api/sessions` (or is deleted entirely). Gateway `CallStateStore` drops video-session ownership. Deprecated JWT claims + stage-WS dual-emission removed.

### B-7.1 — platform-api → thin proxy
- **Ship**: handoff to platform-api: "convert `src/routes/videoSessions.ts` (558 LOC) to a thin proxy → LVS `/api/sessions`. DDB writes retained only for the 'past calls' UI surface (`DocumentEditorPage.tsx:734`)."
- **Done when**: platform-api PR landed; net LOC -350 / +120.

### B-7.2 — Gateway `CallStateStore` drops video
- **Ship**: handoff to websocket-gateway: "`CallStateStore` video-session methods deleted. `CallService` defers session lifecycle to LVS via `/api/sessions/by-lobby/:lobbyName`."
- **Done when**: WSG PR landed.

### B-7.3 — Delete deprecated server-side aliases
- **Ship**: LVS `src/auth/participantTokens.js` stops emitting the `participantId` claim. `roomManager` no longer accepts `?participantId=` query param. `streamEvents.js` stops emitting legacy `producer.added` (only `producer.added.v2`).
- **Test**: All consumers on v0.2.0+ — confirmed via grep across repos.
- **Done when**: Aliases removed; e2e still green.

### B-7.4 — `lvs-react@0.3.0` drops deprecated `participants` field
- **Ship**: `lvs-react@0.3.0` removes `participants` (deprecated since v0.2.0). Consumers use `members` only.
- **Done when**: Published; WSG bumped.

### B-7.5 — Track B retrospective
- **Ship**: `.agent/LVS-REACT-DESIGN.md` "Track B complete" section. Confirm the two seams are closed.
- **Done when**: Doc updated.

**Wave 7 gate**: Project complete. Both seams closed. `selfSiblingPids` deleted. `videoSessions.ts` deleted or proxy. 4 namespaces → 2 (`userId` + `memberId`). 5 state stores → 1 (LVS).

---

## The no-regression e2e set (gate at every wave boundary)

Must pass at the end of every wave. Sourced from `../websocket-gateway/e2e/tests/`:

**Calls (24 specs):** `dm-invite-accept`, `invite-delivery-ground-truth`, `invite-queue-fifo`, `late-join`, `late-screen-share-binding`, `late-localUserId-self-filter`, `ice-restart-mid-call`, `refresh-mid-call`, `resume-after-refresh`, `ws-reconnect-mid-invite`, `ghost-session-eviction`, `camera-toggle`, `camera-toggle-no-flicker`, `setCameraEnabled-stopped-track-recovery`, `screen-share`, `three-person`, `two-tab-camera-bidir`, `recording-composed-playback`, `recording-pill-only-while-live`, `dm-recording-in-list`, `autoplay-block-recovery`, `backgrounded-tab`, `ring-timeout`, `whip-permission-denied`.

**Hangout (5 specs):** `multi-user-hangout-join`, `pre-created-hangout-join`, `no-ghost-tiles`, `no-uuid-labels`, `camera-toggle-recover`.

**If any red at a wave boundary, do not advance.**

---

## Failure modes — "we cancelled mid-wave"

| Cancelled after | Recovery story | Worst remaining state |
|---|---|---|
| Wave 1 | `git rm -r packages/lvs-react/` | Clean. |
| Wave 2 | No publish happened (local file: pin). Delete the dir. No consumer. | Clean. |
| Wave 3.1-3.3 | WSG env-var flip `VITE_VIDEO_PROVIDER=realtime-modules` | Slight bundle bloat until cleanup; functional. |
| Wave 3.4 (one-way) | Re-publish `realtime-modules@v0.11.2` from git history. WSG re-pins. | Multi-hour outage if discovered in prod; ~30min if caught in soak. |
| Wave 4 | Revert LVS commit. Existing routes intact. | Clean. Gateway never adopted new endpoints. |
| Wave 5 | Revert LVS commit. WSG never consumed `mid`. | Clean. Aliases kept everything working. |
| Wave 6 | WSG pin back to `lvs-react@0.1.x`. Wave 5's dual-emission means it still works. | `selfSiblingPids` resurrected; ~250 LOC re-added. |
| Wave 7 | Revert platform-api proxy → restore original. Revert WSG `CallStateStore` deletion. | High-cost cross-repo coordinated revert. |

**Critical**: Waves 1-2, 4-6 are reversible via single revert or env-flip. **Waves 3.4 and 7 are the one-way doors.** Plan is structured so 80% of work lives in the reversible region.

---

## What's not in scope this plan

- **OrgIQ adoption.** Not on this machine. Skip coordination; file hub task if OrgIQ resurfaces.
- **`useLVSPublisher`/`useLVSSubscriber` standalone usage.** Zero gateway consumers. Light-touch parity in Wave 1; LvsClient-direct is the recommended path.
- **`useLVSRecordings` / `useLVSHlsPlayer` / `useLiveCaptions` polish.** Zero gateway consumers. Implement as stubs in Wave 1; flesh out only when a consumer surfaces.
- **Multi-SFU mesh (hub#1180).** Independent track.
- **Recording lifecycle (hub#1189).** Independent track.

## Pinning + publishing decisions

- **`file:` pin pattern, no npm.** Operator decision 2026-06-01: this project is local-only; nothing publishes to npm. lvs-react ships from the SFU repo and is consumed via `"@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"` (matches the historical `web-broadcast-shim` shape WSG already knows).
- **Tilt rsync covers cross-repo sync** — when WSG's Tilt mounts `live-video-streaming/` for the SFU image build, the same rsync makes `packages/lvs-react/` available to the gateway's frontend `node_modules` resolver.
- **Drop-in compatibility is the load-bearing design constraint** of Wave 1. Every prop-name change, every return-field rename happens in Wave 6 — never in Track A.

## References

- `.agent/CONSTITUTION.md` — current architecture phase
- `HANDOFF-FROM-WSG-FOLLOWUPS.md` — open WSG-side gating items
- `packages/lvs-client/src/index.d.ts` — the SDK lvs-react wraps
- `src/api/sessions/index.js` — the alias layer that becomes canonical in Wave 4
- `../realtime-modules/src/client/video/useLVSHangout.ts` — the 1,605-LOC contract source for Wave 1 parity
- `../websocket-gateway/frontend/src/components/hangout/HangoutOverlay.tsx` — the highest-blast-radius consumer for Wave 3
- `../websocket-gateway/src/realtime-fanout/call/CallStateStore.ts` — drops video-session ownership in Wave 7
- `../platform-api/src/routes/videoSessions.ts` — collapses in Wave 7
