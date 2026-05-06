# IVS Event Parity Gaps

Filed: 2026-05-06. These are missing IVS EventBridge event types that
`videonowandlater` will need to drop AWS IVS fully.

## Current state

`WebhookDispatcher` emits `stream.started`, `stream.ended`,
`recording.started`, `recording.completed`, `stream.thumbnail.updated`
via per-channel `webhookUrl` POST (with optional EventBridge envelope
format). `StreamEventsHub` pushes realtime socket.io events for
producer/participant lifecycle.

## Gaps

### 1. Stream Health Change

IVS emits `IVS Stream Health Change` on bitrate degradation, frame
drops, ingest errors. Our SFU tracks QoE metrics (FPS, keyframe
interval) internally but never surfaces them as events.

Source data exists in `src/qoe/` — needs a threshold-based emitter
that fires when metrics cross degradation boundaries.

Event types needed:
- `stream.health.degraded` (bitrate drop >30%, FPS <20, keyframe gap >4s)
- `stream.health.recovered`

### 2. Session Created / Session Ended

IVS distinguishes sessions from streams. A session encompasses the
full participant lifecycle including auth, transport setup, and
teardown — not just media flow. Needed for analytics and billing.

Event types needed:
- `session.created` (participant authenticated + transport allocated)
- `session.ended` (all transports closed, participant fully gone)
- Include: sessionId, participantId, duration, bytesIn, bytesOut

### 3. Channel State Change (admin events)

IVS fires `IVS Channel State Change` when channels are
created/updated/deleted via the admin API. Currently our channel CRUD
has no event emission at all.

Event types needed:
- `channel.created`
- `channel.updated`
- `channel.deleted`

### 4. Global Event Subscription

IVS uses EventBridge rules — any consumer can subscribe to all events
matching a pattern (e.g., all `Stream State Change` across all
channels). Our current model requires a `webhookUrl` set per-channel.

Needed: a global subscription endpoint where a consumer registers a
URL + filter pattern and receives events for all matching channels.
This is what VNL will use — they won't set webhookUrl on every channel
individually.

## Priority

These block VNL from fully replacing IVS event hooks. Items 1-3 are
additive (new emission points in existing code paths). Item 4 is
architectural (new subscription registry + fan-out).
