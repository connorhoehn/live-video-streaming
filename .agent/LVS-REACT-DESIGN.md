# `@connorhoehn/lvs-react` — Design

**Status (2026-06-01)**: Wave 1 shipped. v0.1.0 scaffold lives at `packages/lvs-react/`. Not yet published to npm; consumer adoption gated on Wave 2.

See `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md` for the full 7-wave plan across both tracks. This doc captures the **contract** that the wave plan executes against.

## Mandate

Collapse the parallel-implementation seam (Track A). `realtime-modules/src/client/video/*` (3,704 LOC) and `packages/lvs-client/` are two implementations of the same protocol (WHIP/WHEP/stage-WS). Every video bug requires deciding "is this the realtime-modules layer's fault or the SFU's?"

`@connorhoehn/lvs-react` collapses them: the React hooks live next to the server they wrap, ship with the SFU release cycle, and wrap `LvsClient` underneath instead of carrying a parallel transport.

## Load-bearing design constraint

**Drop-in compatibility with `realtime-modules/client/video` (as of `realtime-modules-v0.11.1`).** Same exports, same prop names, same return field names. **No semantic API change in Track A.**

This is enforced by `packages/lvs-react/test/compat.test.js` — parses realtime-modules's `index.ts` export blocks and asserts set-equality against our runtime + type exports. If the test goes red, the vite-alias migration in Wave 3 stops being a one-line change and becomes a HangoutOverlay rewrite.

Semantic changes (new participant shape, identifier reform, etc.) happen in Track B at v0.2.0+, behind a server-side dual-emission compat window.

## Public surface (v0.1.0)

Mirrored verbatim from `realtime-modules/src/client/video/index.ts`:

- `LVSProvider`, `useLVSContext`, `useSafeLVSContext`, `resolveLVSConfig`
- `useLVSHangout` (load-bearing — 3 consumers in WSG)
- `useLVSPublisher`, `useLVSSubscriber` (zero direct consumers — light-touch parity)
- `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions` (stubs, warn-once on use)
- `whipPublish`, `whepPublish`, `whepTeardown`, `fetchIceServers`, `LVSApiError` (transport escape hatches)
- `decodeJwt`, `decodeArn`, `jwtSecondsRemaining` (JWT helpers)
- `waitForIceGather`, `formatBitrate`, `classifyNetQ`, `NetQuality` (SDP / stats helpers)

Plus an additive surface (acceptable):
- `useSafeLVSContext`, `resolveLVSConfig` (the realtime-modules version had these too; named in our index for explicit re-export)
- `jwtSecondsRemaining` (already in realtime-modules; we made it part of the public surface)
- `whepTeardown` (matches realtime-modules's internal helper; promoted to public)
- Type aliases (`LVSProviderProps`, `WhipPublishOptions`, `WhepPublishOptions`, `DecodedToken`) — additive

The 21 runtime exports + the typed surface in `src/index.d.ts` are the contract.

## The 9 gaps Agent 1's audit named — and where they're closed

Each is a React-shaped concern, not a `LvsClient` concern. Closed in `useLVSHangout.js` (the hook layer), not pushed down into the SDK.

| # | Gap | Resolution |
|---|---|---|
| 1 | Aggregate `connectionState` (`'idle'|'connecting'|'connected'|'reconnecting'|'failed'`) — `LvsClient` only emits its own client-level state | Mapped from `LvsClient.connectionStateChanged`. Track B will extend to merge subscriber-PC states. |
| 2 | `screenStream` as a `MediaStream` wrapper — `LvsClient` exposes `LvsTrack` only | `buildParticipantView` groups `kind === 'screen'` tracks into a fresh `MediaStream` |
| 3 | `firstSeenAt` / `subscriberMs` ghost-producer fields | `firstSeenAtRef` map; 1Hz `setNowTick` re-render so `subscriberMs` updates without external timers |
| 4 | `setCameraEnabled(on)` survives stopped tracks via `replaceTrack` | Three-branch logic: live → flip `enabled`; stopped + `on=true` → getUserMedia + `client.replaceCameraTrack`; fallback to full re-publish. Requires `LvsClient.replaceCameraTrack(kind, MediaStreamTrack)` to land (filed as a follow-up — fallback works without it) |
| 5 | `'waiting-for-producer'` per-subscriber phase (currently stubbed in `useLVSSubscriber`) | Light-touch — phase reported via `useLVSSubscriber`'s own state. Track B can promote to a per-subscriber map on `useLVSHangout` if a consumer needs it |
| 6 | Exp-backoff stage-WS reconnect cap 10s | Lives in `LvsClient.StageDiscovery`; we observe via `connectionStateChanged` |
| 7 | JWT expiry preemption — warn at `<60s`, throw at `<=0` | Checked at effect-mount via `jwtSecondsRemaining` |
| 8 | StrictMode epoch tagging | `effectEpochRef` counter; every async continuation checks `effectEpochRef.current === epoch` |
| 9 | Normalized stats stream (`bitrateBps`, `lossPct`, `fps`, `netq`) | Surfaced via `useLVSPublisher.stats` and `useLVSSubscriber.stats`; defaults zero-valued in v0.1. Real polling deferred to first consumer ask |

Gap #4 has one explicit followup: a `LvsClient.replaceCameraTrack(kind, MediaStreamTrack)` method on the SDK. Implemented today as a soft check (`client.replaceCameraTrack?.(...)` with full-re-publish fallback) so v0.1 ships without an SDK change.

## What's NOT here (deferred)

- `useLVSRecordings`, `useLVSHlsPlayer`, `useLiveCaptions` are stubs that `console.warn` on use. Zero gateway consumers today. Implement when a consumer ships.
- React 16/17 compat. Peer-dep `react@>=18`. Earlier React doesn't support the hook patterns we use.
- SSR. The package depends on `navigator.mediaDevices` + `RTCPeerConnection` — useful only in the browser. SSR consumers should lazy-import.
- Bundled distribution. Ships as ESM source. Consumers' bundlers handle tree-shaking. No `dist/` for v0.1.

## Track B preview (what changes in v0.2.0)

Per Agent 4's identifier-unification plan, v0.2.0 adds:

- New `SessionMember` + `SessionTrack` types alongside the deprecated `HangoutParticipant`/`streams`/`screenStream`.
- `useLVSHangout` returns BOTH `participants` (deprecated, current shape) AND `members` (new shape).
- Consumes the `mid` JWT claim and the `member.owner.changed` stage-WS frame from the server-side compat window.
- Deletes `selfSiblingPids` from gateway consumers (the `isOwner` flag is now server-authoritative).

v0.2.0 stays drop-in installable. Consumer migration is field-by-field, opt-in.

v0.3.0 drops the deprecated `participants` field. Cutover.

## Migration path for `realtime-modules/client/video` consumers (websocket-gateway today)

1. Install `@connorhoehn/lvs-react@0.1.0` alongside `@connorhoehn/realtime-modules`.
2. Add Vite alias gated by env flag: `VITE_VIDEO_PROVIDER=lvs-react|realtime-modules`. Default unchanged.
3. Test suite (29 specs from `e2e/tests/{calls,hangout}/`) with flag ON.
4. 1-week dev soak.
5. Default-flip; delete the realtime-modules `client/video` import sites (other subpaths stay).
6. After production soak: realtime-modules ships v0.12.0 with `client/video` subpath removed.

See Wave 3 in the wave plan for the precise sequence.

## File map

```
packages/lvs-react/
├── package.json              # @connorhoehn/lvs-react@0.1.0, private:true until Wave 2
├── README.md                 # consumer-facing migration note
├── CHANGELOG.md
├── src/
│   ├── index.js              # public barrel (21 runtime exports)
│   ├── index.d.ts            # typed surface
│   ├── LVSProvider.js        # context + provider + resolveLVSConfig
│   ├── useLVSHangout.js      # the load-bearing hook + 9 gap closures
│   ├── useLVSPublisher.js    # light-touch parity wrapper
│   ├── useLVSSubscriber.js   # light-touch parity wrapper
│   ├── stubs.js              # useLVSRecordings + useLVSHlsPlayer + useLiveCaptions
│   ├── jwt.js                # decodeJwt + decodeArn + jwtSecondsRemaining
│   ├── sdp.js                # waitForIceGather (re-export) + formatBitrate + classifyNetQ
│   └── transport.js          # whipPublish + whepPublish + whepTeardown + fetchIceServers + LVSApiError
└── test/
    └── compat.test.js        # drop-in compatibility set-equality
```

## References

- `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md` — execution plan
- `../realtime-modules/src/client/video/index.ts` — the contract source
- `../realtime-modules/src/client/video/useLVSHangout.ts` — the 1,605-LOC reference for the hook semantics
- `packages/lvs-client/src/index.d.ts` — the SDK lvs-react wraps
