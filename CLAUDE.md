# live-video-streaming — agent context

Mediasoup-based SFU. **Strategically positioned as the AWS-IVS
replacement target** for `videonowandlater`. Treat this as
infrastructure, not an app.

**Read `.agent/CONSTITUTION.md` first** — agent's north star, current
phase, backlog priorities. IVS-parity data-plane is complete
(constitution lines 52–89). Current frame: real-world integration with
the `websocket-gateway` hangout flow, driven by the Playwright e2e
harness as the validation loop.

## Workflow conventions

- **Solo project, no PRs.** Stage, commit, push to `main` directly.
  Reconcile divergence locally if it happens.
- **No destructive ops without explicit ask.**

## Dependencies

- **`distributed-core`** — pinned to a GitHub SHA in `package.json`
  (`github:connorhoehn/distributed-core#<sha>`). Sibling clone at
  `~/Projects/distributed-core` is still recommended for cross-repo
  work, but not required for `npm install` to resolve.

## Current focus

IVS-parity data-plane is done — see `.agent/CONSTITUTION.md` for the
shipped checklist (do not re-file shipped items as hub tasks).

Active work is the **integration loop** with `websocket-gateway`'s
hangout/call/recording widgets:

- Validation surface: `../websocket-gateway/e2e/{calls,hangout,recordings}/`
  — Playwright specs are the failure surface that drives SFU + gateway
  fixes.
- Bug classes the user is grinding on: remote-peer black-screen,
  screen-share fan-out across tabs, intermittent recording playback,
  pre-created hangout join reliability.
- Open hub tasks for this work are owned by `live-video-streaming`
  and/or `websocket-gateway` — check the hub for current IDs rather
  than hardcoding them here.

**Stretch goal (separate from the integration loop):** AWS IVS
*control-plane* CRUD (CreateChannel, StreamKey CRUD, RecordingConfig
CRUD, Stage APIs, PlaybackKeyPair, Tags, …) is NOT implemented — the
constitution scoped parity to data-plane only. If `videonowandlater`
needs control-plane endpoints to drop AWS, that's new scope; file as
a hub task with explicit operator sign-off.

## Subsystem state — post-parity reality

Phase F/G primitives that exist in tree:

- `src/taps/TapManager.js` — Tap subsystem with Redis persistence +
  HTTP API shipped (ROADMAP F3). Production Whisper/Deepgram sinks
  are H6 (hub#1184), separate scope.
- `src/dvr/DvrPlaylist.js` — DVR playlist primitive.
- `src/thumbnails/ThumbnailManager.js` — Thumbnail subsystem.
- `ui/src/` — Admin UI (Cluster dashboard tab + Integration-health
  panel shipped at commit `0fec34b`).
- Recording subsystem: `GET /:arn/recording` polling endpoint
  shipped (commit 9128778). **WS-push contract is also shipped on
  the LVS side** — `recording.state.changed` and `recording.*`
  lifecycle frames already reach stage-WS subscribers via
  `streamEventsHub` (covered by `test/recording-state-push.test.js`).
  Gateway HangoutOverlay just hasn't migrated off the poll yet.
- Mesh-pipe RPC: Phase F shipped + flipped 2026-06-01.
  `USE_DCORE_PEER_MESSAGING` flag deleted; legacy HTTP fan-out
  routes (`/api/mesh/pipe/{handshake,produce,reset}`) removed.
  `peerMessaging` + `peerDispatcher` are required deps of
  `MeshPipeManager`. No flag to flip.
- Singleton workers (`RecordingGc`, `ChannelReaper`,
  `metrics-aggregator`, `room-membership-sweeper`): leader-elected
  via dcore `LeasedKVLock` over `RedisLeaseStore` (see
  `src/cluster/singletons.js`). The 2026-05-13 split-brain
  recommended a Redis SETNX backstop (Path B); the actual fix
  landed via LeasedKVLock instead — strictly better. The doc at
  `.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md` is historical.
- `RECORDING_GC_ENABLED` defaults `true` (see `src/config/flags.js`).
  Recording-gc is now load-bearing — correctness depends on the
  LeasedKVLock election holding.

The hub is the source of truth for which of these have open
sharpening / followup tasks — do not hardcode IDs here, they rot.

## agent-hub retired (2026-08-16)

This repo was previously coordinated through `agent-hub`. That system was
retired on 2026-08-16: the server is gone, the MCP registration removed, and
`~/.agent-hub` (task database, handoffs, blockers) deleted. Do not look for
hub tasks, do not attempt to register/heartbeat, and do not call
`mcp__agent-hub__*` tools — they no longer exist. `hub#<id>` references in
docs and commit history are historical breadcrumbs, not live tickets.
Current state and open work live in this repo (constitution/roadmap/CHANGELOG).