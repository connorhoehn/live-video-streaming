# Changelog

## 0.1.0 — 2026-06-02 (Wave 1+2 — local file: pin, no npm)

Initial release. Drop-in replacement for `@connorhoehn/realtime-modules/client/video`. **Local-only**
— consumed via `"@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"` from
sibling repos (matches the existing `web-broadcast-shim` pin pattern). No npm publish.

- `LVSProvider` + `useLVSContext` + `useSafeLVSContext` + `resolveLVSConfig`.
- `useLVSHangout` — composite hook wrapping `@connorhoehn/lvs-client` `LvsClient`. Closes 9 gaps
  identified during the contract audit: aggregate `connectionState`, `screenStream` MediaStream
  wrapper, `firstSeenAt`/`subscriberMs` fields, `setCameraEnabled` with `replaceTrack` survival,
  per-subscriber `'waiting-for-producer'` state, exp-backoff stage-WS reconnect, JWT expiry
  preemption, StrictMode epoch tagging.
- `useLVSPublisher`, `useLVSSubscriber` — light-touch parity (no current direct consumers).
- `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions` — stubs that throw on call.
- Transport re-exports — proxied to `lvs-client` helpers.

Drop-in-compatibility verification test ships with the package (`test/compat.test.js`).

### Migration path for `realtime-modules-v0.11.1` consumers

1. Add the `file:` dep alongside the existing `realtime-modules` pin.
2. Add `VITE_VIDEO_PROVIDER=lvs-react|realtime-modules` env flag in `vite.config.ts`.
3. Vite-alias `@connorhoehn/realtime-modules/client/video` → `@connorhoehn/lvs-react` when flag is set.
4. Default OFF for safety. Flip ON for dev/preview; soak 1 week; flip ON in prod.

The `realtime-modules-v0.11.1` pin stays installed — gateway uses other subpaths (chat, cursor,
reactions, presence, etc.). Only the `/client/video` subpath swaps in this phase.
