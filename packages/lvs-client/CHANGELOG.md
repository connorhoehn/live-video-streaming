# Changelog

## 0.3.0 — 2026-06-02 (Wave 6 of the lvs-react migration)

- **`SessionMember` + `SessionTrack` types** added as the canonical
  seat + track shapes. Carries `memberId` (deterministic per-session
  uuidv5 from JWT `mid` claim), `userId`, `isSelf`, `isOwner`,
  `displayName`, `tracks: SessionTrack[]`, `connectionQuality`, plus
  the legacy `participantId` aliased for back-compat. Both
  `LvsParticipant`/`LvsTrack` (legacy) and `SessionMember`/`SessionTrack`
  (new) ship side-by-side. Wave 7 will retire the legacy shape.
- **`LvsClient.memberId`** + **`LvsClient.userId`** getters read the
  Wave-5 JWT `mid` + `sub` claims. Null on legacy tokens (back-compat).
- ParticipantId resolution now prefers `claims.mid` over `claims.sub`
  for the fallback chain — keeps determinism across tabs of the same
  user when the legacy `participantId` claim isn't passed.

## 0.2.0 — 2026-06-01

- **`getAuthToken` async refresh hook** on `LvsClient`, `WhipPublisher`,
  `WhepSubscriber`, `StageDiscovery`. Called immediately before each WHIP/WHEP
  request and each `subscribe-channel` WS handshake (initial + every
  auto-reconnect). Lets a long-lived session survive the default 1-hour
  stage-token expiry without tearing down. `token` option is still required
  (used to decode JWT claims). Omitting `getAuthToken` keeps the static-token
  contract — full back-compat. (hub#1249 — SDK side)

## 0.1.0 — 2026-05-31

Initial release. First-class LVS-native client SDK; replacement for
`web-broadcast-shim`.

- `LvsClient` lifecycle (`connect`/`publishCamera`/`publishScreenShare`/`leave`/`destroy`).
- `LvsParticipant` typed surface with `tracks`, `audioLevel`,
  `connectionQuality`, `hasScreenShare`, `getTrack(kind)`.
- `LvsTrack` typed wrapper exposing `mediaStreamTrack`,
  `kind: 'audio' | 'video' | 'screen'`, `isScreenShare`,
  `getStats(): Promise<RTCStatsReport>`.
- Direct WHIP/WHEP signaling (no IVS-shape translation). `:screen` is a
  wire-level sub-pid only; the SDK surface uses `track.kind === 'screen'`
  on the original `LvsParticipant`.
- Channel WebSocket discovery via `StageDiscovery` (auto-reconnect,
  typed event stream).
- Typed event surface: `participantJoined/Left`, `trackPublished/Unpublished`,
  `audioLevelChanged`, `connectionQualityChanged`, `connectionStateChanged`,
  `recordingStateChanged`, `error`.
- Hand-written `src/index.d.ts` ships with the package.
- 41 unit tests using `node:test` + in-memory `RTCPeerConnection`/
  `WebSocket`/`fetch` mocks.

ESM-only entry. CJS support is intentionally deferred — modern Node
(≥20) and all major bundlers consume ESM directly. Consumers that need
synchronous `require()` should open an issue.
