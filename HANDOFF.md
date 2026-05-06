# Session Handoff — 2026-05-06

## What was accomplished

### Phase 2: distributed-core ownership swap
- Replaced Redis-backed channel ownership with `ChannelOwnershipRouter` (Raft consensus via distributed-core `ResourceRouter`)
- Feature-gated behind `COORDINATION_OWNERSHIP=on` (default on in distributed-core mode)
- Partition canary validated: TTR=1s, no split-brain, 9/9 checks pass
- Key files: `src/cluster/channel-ownership-router.js`, `src/cluster/coordination.js`, `src/app.js`

### IVS event parity (all 4 gaps closed)
1. **Stream Health Change** — `src/services/streamHealthMonitor.js` polls QoE every 5s, emits `stream.health.degraded`/`recovered` when thresholds crossed (bitrate drop ≥30%, FPS <20, keyframe gap >4s)
2. **Session Created/Ended** — emitted in `src/api/channels/index.js` on WHIP transport connect/close
3. **Channel State Change** — `channel.created`/`updated`/`deleted` emitted on channel mutations in channels API
4. **Global Event Subscription** — `src/api/event-subscriptions.js` REST API (POST/GET/DELETE /api/event-subscriptions) with wildcard or detail-type filtering, matching IVS EventBridge semantics

### Wiring
- `QoeCollector`, `WebhookDispatcher`, and `StreamHealthMonitor` instantiated in `src/app.js` `initializeServices()`, started after servers init, stopped on shutdown
- `WebhookDispatcher` enhanced with global subscriber array, delivers to both per-channel `webhookUrl` AND global subscribers matching filter

## Test status
- 52 unit tests pass (including 15 for ChannelOwnershipRouter)
- Partition canary (k8s, 3-pod): TTR=1s, zero split-brain
- Docker build passes (iptables added for partition testing)

## What's next (backlog priorities)

### Near-term
- **Sustained-load test**: 50 WHIP ingest × 500 WHEP viewers — validate StreamHealthMonitor under load, confirm no false degraded events
- **Recording retention worker**: TTL-based GC for S3/local recordings (currently accumulate forever)
- **Auth hardening**: RS256 + JWKS rotation (see `docs/auth-rs256-status.md`)

### IVS parity remaining (non-event)
- IVS Chat wire-protocol (`/api/channels/:arn/chat` WebSocket) — partially implemented, needs message history + moderation
- DisconnectParticipant / DisconnectUser admin endpoint
- Web Broadcast SDK + Player SDK shims
- HLS Timed Metadata (DATERANGE + in-band ID3) — HLS pipeline works, metadata injection not yet wired

### Infrastructure
- Remove deprecated legacy endpoints (marked hub#1044) once all clients migrate to channel-based WHIP/WHEP
- Promote `COORDINATION_OWNERSHIP` from opt-in to default (remove Redis ownership path)
- Multi-worker mediasoup (currently single worker per pod)

## Deployment notes
- Colima cluster is shared — all resources namespaced (`partition-test` ns for canary, default ns for normal dev)
- Never deploy to AWS; local/Tilt only
- `distributed-core` is a local file dep (`file:../distributed-core`) — both repos must be side-by-side
- Partition test manifest: `k8s/partition-test.yaml` (NET_ADMIN capability required)

## Key commits this session
```
80d28ab feat(events): IVS event parity — health, session, channel lifecycle + global subscriptions
c707124 fix(test): partition canary passes — TTR=1s, no split-brain
813c6bc fix(cluster): connect Redis for ChannelStore in distributed-core mode
cd7bf37 feat(cluster): Phase 2 — replace Redis channel ownership with ResourceRouter (hub#2159)
```
