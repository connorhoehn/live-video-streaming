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

## Install (local file: pin, no npm)

This project is **local-only** — nothing publishes to npm. Consumers pin via `file:` paths,
matching the historical `web-broadcast-shim` pattern WSG already uses.

```jsonc
// frontend/package.json (sibling repo, e.g. websocket-gateway/frontend)
{
  "dependencies": {
    "@connorhoehn/lvs-react": "file:../live-video-streaming/packages/lvs-react"
  }
}
```

Then `npm install` from the sibling repo wires `node_modules/@connorhoehn/lvs-react/` to the
SFU repo's source. Tilt's existing rsync of `live-video-streaming/` to sibling workspaces keeps it
fresh across edits — no rebuild step.

The lvs-react package depends on `@connorhoehn/lvs-client` via a workspace-local `file:../lvs-client`
pin, so a single sibling-repo install resolves the whole chain.

## Status — v0.1.0

- `LVSProvider`, `useLVSContext`, `useSafeLVSContext` — full parity.
- `useLVSHangout` — full parity; closes 9 React-specific gaps Agent-1 identified
  (aggregate `connectionState`, `screenStream` MediaStream wrapper, `firstSeenAt`/`subscriberMs`
  ghost-producer fields, `setCameraEnabled` survives stopped tracks, `'waiting-for-producer'`
  distinct from network failure, exp-backoff stage-WS reconnect, JWT expiry preemption,
  StrictMode epoch tagging, normalized stats stream).
- `useLVSPublisher`, `useLVSSubscriber` — light-touch parity (zero gateway consumers today).
- `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions` — stubbed in v0.1; flesh out when a
  consumer surfaces.
- Transport re-exports (`whipPublish`, `whepPublish`, `fetchIceServers`, `LVSApiError`,
  `waitForIceGather`, `formatBitrate`, `classifyNetQ`, `decodeJwt`, `decodeArn`) — proxy to
  `@connorhoehn/lvs-client` helpers (or thin local helpers where lvs-client doesn't cover).

## Migration plan

See `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md` for the full 7-wave plan across both tracks.
