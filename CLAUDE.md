# live-video-streaming — agent context

Mediasoup-based SFU. **Strategically positioned as the AWS-IVS
replacement target** for `videonowandlater`. Treat this as
infrastructure, not an app.

**Read `.agent/CONSTITUTION.md` first** — agent's north star, current
phase, backlog priorities. The strategic-refresh audit reframed the
roadmap around IVS-parity, scaling, and prod-readiness.

## Workflow conventions

- **Solo project, no PRs.** Stage, commit, push to `main` directly.
  Reconcile divergence locally if it happens.
- **No destructive ops without explicit ask.**

## Dependencies

- **`distributed-core`** — local pin via `file:../distributed-core`
  (private repo, no published artifact). Both repos must be cloned
  side-by-side at `~/Projects/distributed-core` and
  `~/Projects/live-video-streaming` for local dev to resolve.

## IVS parity surface (track in hub backlog)

- IVS Chat wire-protocol (`/api/channels/:arn/chat` WebSocket)
- HLS Timed Metadata (DATERANGE + in-band ID3)
- DisconnectParticipant / DisconnectUser admin
- Web Broadcast SDK + Player SDK shims
- Recording retention worker (TTL GC)
- Auth hardening (RS256 + JWKS)
- Sustained-load testing (50 WHIP × 500 viewers)

Status of each is tracked as hub tasks.

## Hub coordination

Registered with `agent-hub` as the agent named `live-video-streaming`
(role `app`). The orchestrator handoff hub#56 declared this repo as
the IVS-replacement target — preserve that framing in scope decisions.
