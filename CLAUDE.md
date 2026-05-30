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

Phase F/G primitives that exist in tree (some only partially
exercised — see hub for sharpening tasks):

- `src/taps/TapManager.js` — Tap subsystem present; Redis persistence
  + HTTP API not yet wired (ROADMAP F3).
- `src/dvr/DvrPlaylist.js` — DVR playlist primitive.
- `src/thumbnails/ThumbnailManager.js` — Thumbnail subsystem.
- `ui/src/` — Admin UI (Cluster dashboard tab shipped, see
  constitution item #10).
- Recording subsystem: `GET /:arn/recording` polling endpoint
  shipped (commit 9128778). WS-push variant is a known followup so
  gateway can drop its poll loop.
- Singleton workers (`RecordingGc`, `ChannelReaper`): leader-elected
  via `SingletonManager`. SINGLETON-SPLIT-BRAIN-2026-05-13.md flags
  these as migration candidates to dcore `LeasedKVLock`.

The hub is the source of truth for which of these have open
sharpening / followup tasks — do not hardcode IDs here, they rot.

## Hub coordination

Registered with `agent-hub` as the agent named `live-video-streaming`
(role `app`). The orchestrator handoff hub#56 declared this repo as
the IVS-replacement target — preserve that framing in scope decisions.
Agent-hub MCP came back online 2026-05-30 after a downtime window;
expect a backlog refresh in early sessions after that date.

Cross-repo coordination with `websocket-gateway` happens via hub tasks
(both agents file against each other when fixes cross the SFU↔gateway
boundary). Do not edit `../websocket-gateway/` files directly from
this agent's session — file a hub task instead.
`HANDOFF-FROM-WSG-FOLLOWUPS.md` at the repo root captures the open
gateway-side followups currently translated into hub tasks.
