# live-video-streaming — agent context

Mediasoup-based SFU, positioned as the AWS IVS replacement target. Treat it as
infrastructure, not an app. Read `.agent/CONSTITUTION.md` first (north star,
phase, shipped IVS-parity checklist) and `ROADMAP.md`. The aws-agentcore
workspace runs this SFU natively in its Tilt stack (:3902); its current
handoff is `../aws-agentcore/docs/claude-code-handoff-2026-10-12.md`.

The `agent-hub` coordination system was retired on 2026-08-16. `hub#<id>`
references are historical breadcrumbs, not tickets.

## Conventions

- Solo project, no PRs: stage, commit, push to `main` directly.
- No destructive ops without an explicit ask.
- Dependencies (`distributed-core`, `event-catalog`) are pinned by git sha in
  `package.json`; read it for versions. `distributed-core` is the
  **connorhoehn** lineage.

## Commands

```bash
npm start / npm run dev:single
npm test                 # unit (test/*.test.js)
npm run test:integration
npm run test:e2e         # playwright; smoke:browser uses test/browser/playwright.config.js
npm run lint
```

## Scope

IVS-parity **data plane** is complete. IVS control-plane CRUD (channels,
stream keys, recording configs, stages, playback key pairs) is not implemented
and is new scope needing explicit sign-off. Current work is the integration
loop with the gateway/hangout widgets and the OrgIQ huddle/recording flows:
remote-peer black screen, screen-share fan-out, recording playback and
finalization timing, pre-created join reliability.

## Subsystems that exist

- Recording: `GET /:arn/recording` polling plus `recording.state.changed` /
  `recording.*` frames pushed to stage-WS subscribers via `streamEventsHub`.
  `RECORDING_GC_ENABLED` defaults true (`src/config/flags.js`) and is
  load-bearing.
- Singleton workers (`RecordingGc`, `ChannelReaper`, metrics aggregator, room
  membership sweeper) are leader-elected, and channel ownership is held,
  through dcore's fenced lease (`FencedLease` via
  `src/cluster/FencedLeaseStore.js`, lane V1 in `CHANGELOG.md`). Ownership
  writes (WHIP producer creation, mesh pipe produce) carry the fencing token
  and stale tokens are rejected; the 2026-05-13 split-brain doc is historical.
- Mesh-pipe RPC over dcore peer messaging (the HTTP fan-out routes and the
  `USE_DCORE_PEER_MESSAGING` flag are gone).
- `src/taps/TapManager.js` (Redis-persisted taps + HTTP API),
  `src/dvr/DvrPlaylist.js`, `src/thumbnails/ThumbnailManager.js`, admin UI in
  `ui/src/`.
