# Changelog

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
