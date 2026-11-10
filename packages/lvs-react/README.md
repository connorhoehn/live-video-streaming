# @connorhoehn/lvs-react

React hooks for [live-video-streaming](https://github.com/connorhoehn/live-video-streaming). Drop-in
replacement for `@connorhoehn/realtime-modules/client/video` — same public API surface, but the
implementation wraps [`@connorhoehn/lvs-client`](../lvs-client) (the LVS-native SDK) underneath
instead of carrying its own WHIP/WHEP transport.

## Why this exists

The video subset of `realtime-modules` was a parallel implementation of `lvs-client`. Same protocol,
two repos, two release cadences. Every WHIP/WHEP/stage-WS bug required deciding "is this the
realtime-modules layer's fault or the SFU's?"

This package collapses the two into one. The React hooks live next to the server they wrap, and
ship with the SFU release cycle. Same protocol, one implementation.

## Drop-in compatibility

`lvs-react` exports the same symbols with the same signatures as `@connorhoehn/realtime-modules/client/video`
as of `realtime-modules-v0.11.1`. Migration is a vite alias plus a `sed` across import paths — no
component code changes.

```ts
// before
import { useLVSHangout, LVSProvider, decodeArn } from '@connorhoehn/realtime-modules/client/video';

// after
import { useLVSHangout, LVSProvider, decodeArn } from '@connorhoehn/lvs-react';
```

## Install

Published to GitHub Packages. Point the `@connorhoehn` scope at the registry
(`.npmrc`: `@connorhoehn:registry=https://npm.pkg.github.com`), then:

```bash
npm install @connorhoehn/lvs-react @connorhoehn/lvs-client
```

`@connorhoehn/lvs-client` (and `react >= 18`) are peer dependencies — the
consuming app provides them, so only one copy of the client SDK exists in
the bundle.

### Local file: pin (Tilt sibling-repo workflow)

Sibling repos in local dev may instead pin both packages via `file:` paths,
matching the historical `web-broadcast-shim` pattern WSG already uses:

```jsonc
// frontend/package.json (sibling repo, e.g. realtime-examples/frontend)
{
  "dependencies": {
    "@connorhoehn/lvs-client": "file:../live-video-streaming/packages/lvs-client",
    "@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"
  }
}
```

Then `npm install` from the sibling repo wires `node_modules/@connorhoehn/lvs-react/` to the
SFU repo's source. Tilt's existing rsync of `live-video-streaming/` to sibling workspaces keeps it
fresh across edits — no rebuild step. The direct `lvs-client` pin satisfies lvs-react's
peer dependency without touching the registry.

## What's included

- `LVSProvider`, `useLVSContext`, `useSafeLVSContext` — full parity.
- `useLVSHangout` — full parity, including aggregate `connectionState`, a `screenStream`
  MediaStream wrapper, `firstSeenAt`/`subscriberMs` ghost-producer fields, `setCameraEnabled`
  that survives stopped tracks, a `'waiting-for-producer'` state distinct from network failure,
  exponential-backoff stage-WS reconnect, JWT expiry preemption, StrictMode epoch tagging and a
  normalized stats stream.
- `useLVSPublisher`, `useLVSSubscriber` — light-touch parity.
- `useLVSRecordings` (LVS `GET /api/channels/:arn/recordings`) and `useLVSHlsPlayer` (DVR
  playlist URL for a time window) — same signatures as realtime-modules. `useLiveCaptions` is
  not provided: captions come from the gateway, use realtime-modules' hook.
- Transport re-exports (`whipPublish`, `whepPublish`, `fetchIceServers`, `LVSApiError`,
  `waitForIceGather`, `formatBitrate`, `classifyNetQ`, `decodeJwt`, `decodeArn`) — proxy to
  `@connorhoehn/lvs-client` helpers (or thin local helpers where lvs-client doesn't cover).
