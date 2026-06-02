# Changelog

## 0.1.0 — Unreleased (Wave 1)

Initial scaffold. Drop-in replacement for `@connorhoehn/realtime-modules/client/video`.

- `LVSProvider` + `useLVSContext` + `useSafeLVSContext` + `resolveLVSConfig`.
- `useLVSHangout` — composite hook wrapping `@connorhoehn/lvs-client` `LvsClient`. Closes 9 gaps
  identified during the contract audit: aggregate `connectionState`, `screenStream` MediaStream
  wrapper, `firstSeenAt`/`subscriberMs` fields, `setCameraEnabled` with `replaceTrack` survival,
  per-subscriber `'waiting-for-producer'` state, exp-backoff stage-WS reconnect, JWT expiry
  preemption, StrictMode epoch tagging.
- `useLVSPublisher`, `useLVSSubscriber` — light-touch parity (no current direct consumers).
- `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions` — stubs that throw on call.
- Transport re-exports — proxied to `lvs-client` helpers.

Drop-in-compatibility verification test ships with the package.
