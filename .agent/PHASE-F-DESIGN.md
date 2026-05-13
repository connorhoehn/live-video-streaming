# Phase F: Migrate mesh-pipe RPC to PeerMessageDispatcher

Status: **SHIPPED 2026-05-12** behind `USE_DCORE_PEER_MESSAGING=true` flag.
Default off — HTTP path remains the production default for one bake cycle.
Author: 2026-05-12 session
Target distributed-core version: v0.17.1+

## Shipped artifacts

- `src/services/cluster-adapter.js` — `peerMessaging` + `peerDispatcher` lazy accessors
  (constructed from `clusterManager.getTransport()`, NOT distributed-core's
  internal `cluster.peer` which is null in our 'crdt' registry path).
- `src/mesh/MeshPipeManager.js` — dual-transport. `_sendProduceRpc` helper +
  branches in `_broadcastReset`, `_sendResetTo`, `ensurePipe`. Handler
  registration in `_registerDispatcherHandlers` (called from `start()` when
  `useDcorePeer` is true).
- `src/app.js` — wires `clusterAdapter.peerMessaging`/`peerDispatcher` onto
  MeshPipeManager during dcore initialization. Computes `useDcorePeer` from
  env flag at the same time.

## Test coverage

- `test/cluster-adapter-peer-messaging.test.js` (4/4) — F.0 plumbing
- `test/mesh-pipe-dcore-transport.test.js` (4/4) — F.1 dual-transport routing
- `test/mesh-pipe-idempotency.test.js` (5/5) — Phase C regression still green
- `test/cluster-adapter-bind.test.js` (6/6) — bind-address fix unaffected
- `test/cluster-adapter-getalivenodes.test.js` (6/6) — defect 2b fix unaffected

## How to enable

```
USE_DCORE_PEER_MESSAGING=true
```

— in dcore mode only (plain `USE_DISTRIBUTED_CORE=true` is required for
PeerMessaging to even exist). The flag is a no-op in legacy mode because
`clusterAdapter.peerMessaging` returns null when there's no Cluster.

## Live verification (not done in this session)

After flipping to dcore mode AND setting the flag, run
`scripts/validate-cross-pod-watch.sh` and confirm 5/5 cross-pod-watch
passes. Compare metrics on `peer.request.duration` vs the legacy
`mesh.pipe.http.duration` to validate latency profile.

## Goal

Replace the mesh-pipe HTTP-POST control-plane (3 endpoints under
`/api/mesh/pipe/*`) with distributed-core's `PeerMessageDispatcher`
(typed request/response over `PeerMessaging` which rides the cluster's
gossip TCP transport).

## BLOCKER LIFTED — 2026-05-12 (same day, post-design)

The "cluster.peer is null in CRDT mode" blocker was overstated. Initial
investigation noted that `Cluster.create()` only constructs PeerMessaging
internally for Raft or when `hintedHandoff` is configured (see
`distributed-core/src/cluster/Cluster.ts:549-628`). But:

- `Cluster.clusterManager` is **public**
- `ClusterManager.getTransport()` is **public** (returns the `Transport`)
- `PeerMessaging` constructor is **exported** and accepts
  `(nodeId, transport, clusterManager, config?)`

So Phase F can construct PeerMessaging itself in ClusterAdapter without
needing distributed-core to expose anything more:

```js
const { PeerMessaging, PeerMessageDispatcher } = require('distributed-core');
const peer = new PeerMessaging(
  this.nodeId,
  this._cluster.clusterManager.getTransport(),
  this._cluster.clusterManager
);
peer.start();
const dispatcher = new PeerMessageDispatcher({ peerMessaging: peer });
```

This is the implemented path. See commit fef449d's follow-up.

## Why now / why not now

**Why eventually**:
- PeerMessaging is membership-aware: pending requests are rejected when
  peers depart mid-flight, instead of waiting on a 4s HTTP timeout.
- Built-in correlation IDs + dedup cache at the transport layer reduces
  the surface area where application-level idempotency must be enforced
  (the guard in `MeshPipeManager.handleRemoteProduce` is defense-in-depth,
  but a transport-level dedup is cleaner).
- Single delivery channel: no separate HTTP server, no `makeHttpRequest`
  retry semantics, no `JSON.parse(responseBody)` plumbing.
- Hinted handoff (PeerMessaging integrates with `HintedHandoffQueue`):
  peer offline → message stored, replayed when peer recovers. The HTTP
  flow has no equivalent — `fanOutProducer` logs a warn and drops the
  producer if any pipe is missing.

**Why blocked right now**:
1. **PeerMessaging requires a Cluster instance**, which only exists in
   dcore mode (`USE_DISTRIBUTED_CORE=true`). Legacy mode has no
   `clusterAdapter._cluster` to ride on.
2. **Defect 2b**: fan-out is not firing at all in dcore mode
   (`WHIP fan-out triggered` log missing on sfu-0). Migrating fan-out
   to PeerMessageDispatcher cannot deliver value until the path is
   reaching `MeshPipeManager.fanOutProducer` in the first place.
3. **The idempotency guard from defect 2a is shipped** (commit cf6d8bf).
   It neutralizes the most common duplicate-delivery failure mode
   regardless of which transport (HTTP or PeerMessaging) is used. So
   the migration's "fix dcore-mode" pressure is reduced.

## Current HTTP-RPC contract

Three endpoints in `src/handlers/api/index.js:498-500`, all under
`/api/mesh/pipe/*`, all routed through `src/api/mesh/*.js` handlers:

### 1. POST `/api/mesh/pipe/handshake`

Caller-side: `MeshPipeManager.ensurePipe()` (initiator only, lower-id-initiates)
Receiver-side: `MeshPipeManager.handleHandshake()`

Request:
```json
{
  "sourceNodeId": "sfu-0",
  "ip": "10.244.0.42",
  "port": 40123,
  "srtpParameters": null
}
```
Response:
```json
{
  "transportId": "...",
  "ip": "10.244.0.43",
  "port": 40456,
  "srtpParameters": null
}
```

Semantics: idempotent-by-replace (fresh handshake evicts existing pipe).

### 2. POST `/api/mesh/pipe/produce`

Caller-side: `MeshPipeManager.fanOutProducer()` (source side; per producer per peer)
Receiver-side: `MeshPipeManager.handleRemoteProduce()`

Request:
```json
{
  "sourceNodeId": "sfu-0",
  "originalProducerId": "uuid",
  "id": "uuid",
  "kind": "video",
  "rtpParameters": { "codecs": [], "...": "..." },
  "paused": false,
  "roomId": "arn:test",
  "participantId": "pub-a"
}
```
Response:
```json
{ "id": "uuid" }
```

Semantics: idempotent (handled by `_inflightProduces` + mediasoup-error catch).

### 3. POST `/api/mesh/pipe/reset`

Caller-side: `MeshPipeManager.evictPipe()` / `._broadcastReset()` (fire-and-forget)
Receiver-side: `MeshPipeManager.handleReset()` (drops peer's pipe to sender)

Request:
```json
{ "sourceNodeId": "sfu-0" }
```
Response: 200 (body ignored)

Semantics: fire-and-forget; failures swallowed.

## Target PeerMessageDispatcher contract

PeerMessageDispatcher provides two handler shapes (see
`distributed-core/src/messaging/peer/PeerMessageDispatcher.ts`):

- `handle(topic, handler)` — fire-and-forget
- `handleRequest(topic, handler)` — request/response

Caller-side, PeerMessaging exposes (via `NodeHandle`):
- `sendToPeer(peerId, topic, payload, opts)` — fire-and-forget
- `requestPeer(peerId, topic, payload, opts)` — request/response

### Topic mapping

| HTTP endpoint | Peer topic | Shape | Notes |
|---|---|---|---|
| `POST /api/mesh/pipe/handshake` | `mesh.pipe.handshake` | request | Reply with `{transportId, ip, port, srtpParameters}` |
| `POST /api/mesh/pipe/produce` | `mesh.pipe.produce` | request | Reply with `{id}` |
| `POST /api/mesh/pipe/reset` | `mesh.pipe.reset` | message | fire-and-forget |

### Payload shapes — unchanged

Reuse the same JSON shapes documented above. The wrapper is the only
thing that changes.

## Cutover strategy

### Phase F.0 — Plumbing (this design lays out, future session implements)

1. Add `get peerMessaging()` accessor to `ClusterAdapter` that exposes
   `this._cluster?.node?.peer` (the PeerMessaging instance).
2. Add `get peerDispatcher()` accessor that constructs a single
   `PeerMessageDispatcher` once per ClusterAdapter lifecycle.
3. Document the constraint: `peerDispatcher` is `null` in legacy mode.

### Phase F.1 — Implement dual-transport layer in MeshPipeManager

Constructor accepts `{ peerDispatcher }` (optional). When non-null,
register dispatcher handlers for the 3 topics; outbound RPCs route via
`peerDispatcher.peer.requestPeer`/`sendToPeer` instead of HTTP. When
null, fall back to existing `makeHttpRequest` path.

Critical: register handlers BEFORE calling `peerDispatcher.start()`.
Once started, calling `handle()` again has no effect (existing handlers
stay wired, new ones are queued for next `start()`).

### Phase F.2 — Wire `MeshPipeManager` to dcore mode

In `src/app.js` initialization, when in dcore mode pass
`peerDispatcher: clusterAdapter.peerDispatcher` to `new MeshPipeManager(...)`.
In legacy mode pass `null` (or omit).

### Phase F.3 — Optional: deprecate HTTP routes when fully migrated

Once dcore mode is the production default and confidence is built,
remove `src/api/mesh/handshake.js`, `produce.js`, `reset.js` and the
HTTP route mounts. Keep the dual-transport code in MeshPipeManager for
one more cycle as fallback, then collapse.

## Test scenarios needed

1. **Cross-pod-watch in dcore mode + PeerMessageDispatcher enabled**:
   producer published on sfu-0 must be consumable from sfu-1 via WHEP.
   Currently 0/5 in dcore (defect 2b); target 5/5 after this migration.
2. **Cross-pod-watch in legacy mode + PeerMessageDispatcher disabled**:
   regression check — 5/5 must hold.
3. **Peer departs mid-handshake**: PeerMessaging should reject the
   pending request with `PeerDisconnectedError`. Handler-side should
   gracefully unwind without leaking a pipe transport.
4. **Concurrent fan-out**: 50 producers fanned-out simultaneously to
   2 peers; PeerMessaging's per-peer outbound queue should NOT
   backpressure-fail unless `maxQueueSize` is hit.
5. **Idempotency**: duplicate `mesh.pipe.produce` request with same `id`
   from same `sourceNodeId` → MeshPipeManager's existing guard handles
   it identically regardless of transport. Regression: the existing
   `test/mesh-pipe-idempotency.test.js` must continue to pass.

## Risks

1. **PeerMessaging connection state on cold boot**: outbound `requestPeer`
   may fail with `PeerNotAliveError` until gossip converges. The HTTP
   path has the same race (peer pod not Ready → 503) but with different
   error shapes; existing retry logic in `MeshPipeManager` is HTTP-centric.
2. **Backpressure semantics differ**: PeerMessaging's `maxQueueSize` (default
   1000) is per-peer-pair. The HTTP path has no such limit (it relies on
   the receiving pod's HTTP server queue). Cluster-wide fan-out of many
   producers could trip backpressure faster than HTTP did.
3. **Topic naming**: `mesh.pipe.*` topics collide with no current
   distributed-core topic (verified via grep — dcore uses `cluster:*`,
   `entity:*`, `raft:*`). Safe namespace.

## Interaction with defect 2b

Defect 2b is "fan-out path not firing in dcore mode" — `MeshPipeManager.fanOutProducer`
is never called when WHIP completes. Hypothesis: `deps.meshPipeManager`
is null/undefined when reached in `whip.js` in dcore mode.

This Phase F design assumes `fanOutProducer` IS being called. If 2b is
caused by the manager itself not being constructed in dcore mode, the
migration design is unaffected — the fix to 2b instantiates the
manager, and then Phase F substitutes its transport. If 2b is caused by
something else (e.g. the WHIP handler short-circuiting before
fan-out), the fix may interact with Phase F in unforeseen ways. Recheck
this design after 2b is closed.

## Status / next action

- **Now**: this design is shipped. No code changes for Phase F itself.
- **Unblock when**: defect 2b is fixed and dcore-mode cross-pod-watch
  validates the legacy HTTP path works end-to-end. Then Phase F can be
  executed mechanically — first plumbing (F.0), then dual-transport
  layer (F.1), then wiring (F.2), with regression tests at each step.
- **Estimated effort**: ~1 focused session for F.0-F.2 once 2b is closed.
