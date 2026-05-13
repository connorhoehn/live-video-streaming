# Proposal: Eliminate Redis from Live-Video-Streaming Cluster Coordination

**Date**: 2026-05-05
**Scope**: live-video-streaming (consumer) + distributed-core (provider)
**Goal**: Remove Redis from the cluster coordination path (gossip backplane, metrics broadcast, pipe-pull signaling, entity discovery). Redis remains for application-layer data stores (ChannelStore, chat history, recording registry, rate limiter).

---

## Problem Statement

The live-video-streaming SFU cluster currently depends on Redis PubSub for three functions:

1. **Metrics broadcast** — `peerLoad.js` publishes `{ egressBps, channelCount, cpuPct, ts }` to `sfu:metrics:` every 5s
2. **Pipe-pull signaling** — WHEP handler sends `sfu:pipe:pull` to a specific peer, expects RTP params back
3. **Entity discovery replication** — `EntityRegistrySyncAdapter` uses Redis PubSub to replicate CRDT state across pods

The system's own documentation admits Redis is redundant for membership ("nodes still see each other via TCP gossip") but remains a **single point of failure** for entity discovery and pipe-pull — the two most latency-sensitive paths.

### Why Redis is wrong here

| Concern | Detail |
|---------|--------|
| **SPOF** | Redis down = no cross-pod scaling (pipe-pull fails), no entity discovery convergence |
| **Unnecessary hop** | Pods already have direct TCP connections via gossip; routing through Redis adds 1-3ms per message |
| **Operational cost** | Redis must be deployed, monitored, scaled, patched — for a cluster of 3-8 pods that already talk to each other |
| **Semantic mismatch** | Redis PubSub is fire-and-forget with no delivery guarantees; distributed-core's PeerMessaging offers at-least-once, FIFO, backpressure, and hinted handoff |

---

## Proposed Architecture

Replace all three Redis uses with native distributed-core primitives:

```
┌─────────────┐         TCP gossip          ┌─────────────┐
│   SFU Pod A │◄──────────────────────────►│   SFU Pod B │
│             │                              │             │
│  EventBus ──┼── cluster-wide broadcast ──►│── EventBus  │
│  PeerMsg  ──┼── direct request/response ─►│── PeerMsg   │
│  CRDT Reg ──┼── gossip convergence ──────►│── CRDT Reg  │
│             │                              │             │
└─────────────┘                              └─────────────┘
         ▲                                          ▲
         │          No Redis anywhere               │
         └──────────────────────────────────────────┘
```

---

## Migration Plan

### Phase 1: Metrics Broadcast via EventBus

**Replace**: `redis.publish('sfu:metrics:', JSON.stringify(metrics))`
**With**: `cluster.eventBus.publish('sfu.metrics.load', metrics)`

The EventBus automatically fans out to all cluster members via the gossip transport. No subscription management needed — all nodes receive all events. The `MediaSoupLoadPlacement` strategy subscribes locally:

```javascript
// peerLoad.js — publishing
setInterval(() => {
  cluster.eventBus.publish('sfu.metrics.load', {
    egressBps: getEgressBps(),
    channelCount: getChannelCount(),
    cpuPct: getCpuPct(),
    ts: Date.now()
  });
}, 5000);

// loadPlacement.js — consuming
cluster.eventBus.subscribe('sfu.metrics.load', async (event) => {
  peerLoadMap.set(event.sourceNodeId, event.payload);
});
```

**Effort**: Small. Swap Redis publish/subscribe calls for EventBus equivalents.
**Risk**: Low. Metrics are advisory; stale data from a missed gossip round is no worse than a missed Redis message.

### Phase 2: Pipe-Pull via PeerMessaging Request/Response

**Replace**: `redis.publish('sfu:pipe:pull', JSON.stringify({ target, rtpParams }))`
**With**: `cluster.peerMessaging.requestPeer(targetNodeId, 'sfu.pipe.pull', rtpRequest)`

This is the biggest win. The current Redis-based pipe-pull has no built-in correlation — the app must manually match responses to requests. PeerMessaging provides:

- Automatic request/response correlation via envelope IDs
- 5s timeout with configurable retry
- Direct TCP (no Redis hop) — ~1ms vs ~3-5ms
- Error surfacing via `PeerHandlerError`
- At-least-once delivery semantics

```javascript
// whep.js — requesting pod (sfu-2)
const rtpParams = await cluster.peerMessaging.requestPeer(
  ownerNodeId,       // sfu-1
  'sfu.pipe.pull',
  { producerId, kind, roomId },
  { timeout: 5000, deliverySemantics: 'at-least-once' }
);

// pipePullHandler.js — owning pod (sfu-1)
cluster.peerMessaging.onPeerRequest('sfu.pipe.pull', async (ctx) => {
  const { producerId, kind, roomId } = ctx.payload;
  const pipeTransport = await createPipeTransport(ctx.from);
  const pipeProducer = await pipeTransport.produce(producerId);
  return { rtpParameters: pipeProducer.rtpParameters, pipeId: pipeTransport.id };
});
```

**Effort**: Medium. Requires refactoring the pipe-pull handler from pub/sub fire-and-forget to request/response pattern.
**Risk**: Medium. This is the latency-critical path — must verify sub-5ms p99 in staging before cutting over.

### Phase 3: Entity Discovery via Gossip-Only Convergence

**Replace**: Redis-backed `PubSubManager` in `EntityRegistrySyncAdapter`
**With**: Gossip-only convergence (already supported as default mode)

The `CrdtEntityRegistry` already converges via gossip anti-entropy rounds. For a cluster of 3-8 SFU pods, full convergence takes <2s. The Redis backplane was an optimization for faster propagation — but with direct TCP gossip at 1s intervals and fanout of 3, a 6-node cluster converges in 2 rounds (~2s worst case).

```javascript
// cluster config change
const cluster = new Cluster({
  // ...existing config
  entityRegistry: {
    syncMode: 'gossip',  // drop 'redis-pubsub' mode
    antiEntropyInterval: 2000,
    tombstoneTtl: 60000
  }
});
```

**Effort**: Small. Configuration change + remove Redis PubSub adapter wiring.
**Risk**: Low. Entity convergence may take 1-2s longer in edge cases, but room ownership is stable — it only changes on node death (6s timeout) or explicit transfer.

### Phase 4: Remove Redis from Cluster Coordination Path

After phases 1-3 are validated in staging:

1. Remove Redis PubSub config from `src/cluster/kernel.js` (`pubsub: { type: 'redis', url: redisUrl }` → gossip-native)
2. Remove Redis health check from cluster readiness probe (keep for app-layer readiness)
3. Update cluster documentation to reflect gossip-only coordination

**Note**: Redis remains in the stack for application-layer concerns:
- **ChannelStore** — channel metadata persistence
- **Chat** — message history + pub/sub for IVS chat wire-protocol
- **Recording registry** — active recordings state
- **Rate limiter** — sliding window counters (`src/middleware/rateLimiter.js`)

These are legitimate Redis use cases (mutable app data with query patterns, sliding-window counters). The cluster coordination path is the wrong fit for Redis — it's the application data path where Redis earns its keep.

**Effort**: Small config change.
**Risk**: None if phases 1-3 are validated.

---

## Performance Comparison

| Metric | Redis Backplane | Native (Gossip + PeerMessaging) |
|--------|----------------|--------------------------------|
| Pipe-pull latency (p50) | ~3ms | ~1ms |
| Pipe-pull latency (p99) | ~8ms | ~3ms |
| Metrics broadcast lag | ~2ms (Redis publish) | ~1s (next gossip round) |
| Entity convergence | ~50ms (Redis PubSub) | ~2s (gossip anti-entropy) |
| Failure recovery | Redis down = blocked | Graceful (gossip continues) |
| Infrastructure | Redis cluster to manage | Zero additional services |

**Trade-off**: Entity convergence is slower (~2s vs ~50ms), but this only matters when a new room is created and a viewer hits a different pod within that 2s window — an extremely rare race that the existing 307-redirect mechanism already handles correctly (retry after redirect).

---

## Validation Criteria

- [ ] All pipe-pull operations complete in <5ms p99 without Redis
- [ ] Load placement decisions reflect accurate metrics within 10s (2 broadcast cycles)
- [ ] Room ownership converges across all pods within 3s of creation
- [ ] Node death recovery (AutoReclaimPolicy) works without Redis
- [ ] Zero Redis connections in staging cluster for 24h with no functional regression
- [ ] Load test: 50 concurrent rooms, 200 viewers, cross-pod pipe-pulls — no failures

---

## Dependencies

- **distributed-core**: Verify that `Cluster.create()` supports a non-Redis PubSub backend config (gossip-native mode). If the `pubsub: { type: 'gossip' }` option isn't already exposed, this is the one small enablement task on the distributed-core side.
- **live-video-streaming**: Primary work — swap `pubsub: { type: 'redis', url }` to `pubsub: { type: 'gossip' }` in `src/cluster/kernel.js`, rewire `peerLoad.js` metrics publishing, verify pipe-pull still works (it already uses PeerMessaging at app layer, so the transport swap should be transparent).

---

## Task Breakdown

| # | Task | Phase | Owner | Priority |
|---|------|-------|-------|----------|
| 1 | Verify distributed-core exposes `pubsub: { type: 'gossip' }` config option in Cluster.create() — add if missing | 0 | distributed-core | P1 |
| 2 | Switch `src/cluster/kernel.js` pubsub config from `{ type: 'redis' }` to `{ type: 'gossip' }` | 1 | live-video-streaming | P1 |
| 3 | Replace `sfu:metrics:` Redis pub/sub with EventBus in `peerLoad.js` + `loadPlacement.js` | 1 | live-video-streaming | P2 |
| 4 | Verify pipe-pull still works (already uses PeerMessaging at app layer — transport swap should be transparent) | 2 | live-video-streaming | P1 |
| 5 | Switch EntityRegistrySyncAdapter to gossip-only mode | 3 | live-video-streaming | P2 |
| 6 | Integration test: multi-pod cluster without Redis PubSub, verify pipe-pull + metrics + entity convergence | 4 | live-video-streaming | P1 |
| 7 | Remove Redis PubSub config from cluster path, update cluster docs | 4 | live-video-streaming | P3 |
