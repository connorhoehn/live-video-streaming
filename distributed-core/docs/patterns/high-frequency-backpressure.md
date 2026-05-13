# Pattern — high-frequency writes with backpressure control

How to compose ResourceRouter + DistributedSession + SharedStateManager + BackpressureController + DistributedLock + ClusterLeaderElection to handle high-frequency state updates (~100 Hz per client) without starving the event loop, while maintaining exclusive resource ownership and leader-based coordination.

This pattern extends [`entity-ownership-reclaim.md`](./entity-ownership-reclaim.md) with additional primitives for workloads where many clients generate rapid updates (media telemetry, sensor data, live stats) that would otherwise flood PubSub or CPU-bound processing.

## When to use this pattern

**Use this when:**
- Clients generate high-frequency updates (50+ Hz per client, hundreds of clients).
- You need backpressure to prevent unbounded queue growth and event-loop starvation.
- Resources require exclusive ownership (one transcoder per stream, one SFU per room).
- Leader election is needed for cluster-wide coordination (e.g. room controller, global scheduler).

**Don't use this when:**
- Update frequency is low (<10 Hz aggregate across all clients) — the entity-ownership pattern alone is sufficient.
- Shared-state (CRDT) semantics are acceptable — you don't need exclusive locks.
- Single-node deployment — the cross-node sync overhead isn't worth it.

## Primitives composed

Includes all primitives from [`entity-ownership-reclaim.md`](./entity-ownership-reclaim.md) plus:

| Primitive | Role |
|---|---|
| **BackpressureController** | Throttles high-frequency operations (stats firehose, telemetry) to prevent event-loop starvation. Tracks pending count, drops excess work when over budget. |
| **DistributedLock** | Mutual exclusion primitive for exclusive resource access (e.g. one transcoder per stream). Uses EntityRegistry + sync for cross-node lock visibility. |
| **ClusterLeaderElection** | Picks one leader node for cluster-wide coordination (room controller, global cron, etc.). Built on top of DistributedLock. |
| **ConnectionRegistry (with `allowReconnect: true`)** | Tracks participants across reconnects. When a node dies, clients can reconnect to a different node and resume their session without losing state. |

## Why BackpressureController matters

**Problem:** A live-video SFU with 50 clients at 100 Hz per client generates 5,000 stat packets per second. Naive handling:

```ts
setInterval(() => {
  for (const client of clients) {
    await pubsub.publish('stats', { clientId: client.id, ... });
  }
}, 10); // 100 Hz
```

**Result:** PubSub buffer grows unbounded → memory exhaustion or event-loop starvation.

**Solution:** BackpressureController batches pending operations and drops excess when over budget:

```ts
import { BackpressureController } from 'distributed-core';

const bp = new BackpressureController({
  maxPending: 100,          // drop when >100 pending operations
  onDrop: (op) => metrics.increment('stats.dropped'),
  batchSize: 10,            // process 10 at a time
  intervalMs: 50,           // drain every 50ms
});

setInterval(() => {
  for (const client of clients) {
    bp.enqueue({
      clientId: client.id,
      timestamp: Date.now(),
      // ... stats payload
    });
  }
}, 10); // 100 Hz

bp.on('batch', async (batch) => {
  // Batch-publish to PubSub — 1 round-trip for N items
  await pubsub.publish('stats-batch', batch);
});
```

**Result:** bounded memory, controlled CPU usage, graceful degradation under load.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│                    PubSub Bus                              │
└───────┬────────────────────────────────────┬───────────────┘
        │                                    │
        ▼                                    ▼
  ┌─────────────────────┐          ┌─────────────────────┐
  │     Node A          │          │     Node B          │
  │  ┌──────────────┐   │          │  ┌──────────────┐   │
  │  │3x EntityReg  │   │◄─sync───►│  │3x EntityReg  │   │
  │  │ (routing,    │   │          │  │ (routing,    │   │
  │  │  locks,      │   │          │  │  locks,      │   │
  │  │  election)   │   │          │  │  election)   │   │
  │  └──────┬───────┘   │          │  └──────┬───────┘   │
  │         │           │          │         │           │
  │  ┌──────▼────────┐  │          │  ┌──────▼────────┐  │
  │  │ResourceRouter │  │          │  │ResourceRouter │  │
  │  │+ AutoReclaim  │  │          │  │+ AutoReclaim  │  │
  │  └──────┬────────┘  │          │  └──────┬────────┘  │
  │         │           │          │         │           │
  │  ┌──────▼──────────┐│          │  ┌──────▼──────────┐│
  │  │Distributed      ││          │  │Distributed      ││
  │  │Session          ││          │  │Session          ││
  │  └──────┬──────────┘│          │  └──────┬──────────┘│
  │         │           │          │         │           │
  │  ┌──────▼──────────┐│          │  ┌──────▼──────────┐│
  │  │Backpressure     ││          │  │Backpressure     ││
  │  │Controller       ││          │  │Controller       ││
  │  │(100 Hz stats)   ││          │  │(100 Hz stats)   ││
  │  └─────────────────┘│          │  └─────────────────┘│
  └─────────────────────┘          └─────────────────────┘

Client @ 100 Hz → BackpressureController batches → PubSub publish
```

## Code example — live-video pattern

The `examples/live-video/` demo stress-tests this pattern with 50 clients at 100 Hz generating 5,000 packets/sec aggregate. Below is the core wiring (simplified from `LiveVideoNode.ts` and `StatsFirehose.ts`).

### Step 1: Create separate registries

```ts
import { EntityRegistryFactory } from 'distributed-core';

const routingRegistry = EntityRegistryFactory.createMemory(nodeId);
const connRegistry = EntityRegistryFactory.createMemory(`${nodeId}-conn`);
const lockRegistry = EntityRegistryFactory.createMemory(`${nodeId}-lock`);
const electionRegistry = EntityRegistryFactory.createMemory(`${nodeId}-election`);
```

**Why four registries?** Each stateful primitive (ConnectionRegistry, DistributedLock, ClusterLeaderElection) calls `registry.stop()` internally during teardown. Sharing one registry would cause one primitive's teardown to pull the rug from the others. Separate registries prevent lifecycle interference.

**Library observation:** This is boilerplate. A "shared-registry" mode where `stop()` is a no-op would reduce this to one registry + four namespaced views.

### Step 2: Wire EntityRegistrySyncAdapter for each registry

```ts
import { EntityRegistrySyncAdapter } from 'distributed-core';

const routingSync = new EntityRegistrySyncAdapter(
  routingRegistry,
  pubsub,
  nodeId,
  { topic: 'video-entity-sync' },
);

const lockSync = new EntityRegistrySyncAdapter(
  lockRegistry,
  pubsub,
  nodeId,
  { topic: 'video-lock-sync' },
);
```

**Why two sync adapters?** The lock registry needs cross-node sync for DistributedLock to work correctly: when Node A proposes a lock on `stream-X`, Node B must see that BEFORE proposing its own lock, otherwise both see an empty registry and both believe they won. Separate topics prevent routing mutations from interfering with lock CAS operations.

### Step 3: Wire ResourceRouter + AutoReclaimPolicy

```ts
import { ResourceRouter, AutoReclaimPolicy } from 'distributed-core';

const router = new ResourceRouter(nodeId, routingRegistry, clusterManager, {
  metrics: metricsRegistry,
});

const autoReclaim = new AutoReclaimPolicy({
  router,
  placement: router.placement,
  minJitterMs: 50,
  maxJitterMs: 300,
});
```

Same as [`entity-ownership-reclaim.md`](./entity-ownership-reclaim.md).

### Step 4: Wire DistributedLock for exclusive transcoder ownership

```ts
import { DistributedLock } from 'distributed-core';

const lock = new DistributedLock({
  nodeId,
  registry: lockRegistry,
  ttlMs: 10_000,           // lock expires after 10s without renewal
  renewIntervalMs: 3_000,  // renew every 3s to keep lock alive
});

// Acquire exclusive lock on a transcoder resource:
const acquired = await lock.tryAcquire('transcoder-stream-X');
if (acquired) {
  // This node now holds exclusive transcoder ownership for stream-X.
  // Other nodes calling tryAcquire('transcoder-stream-X') will see false.
}

// Release when done:
await lock.release('transcoder-stream-X');
```

**Use case:** In a live-video SFU, multiple nodes may try to spin up a transcoder for the same stream. DistributedLock ensures only one node wins. If that node dies, the lock TTL expires and another node can acquire it.

### Step 5: Wire ClusterLeaderElection for room controller

```ts
import { ClusterLeaderElection } from 'distributed-core';

const election = new ClusterLeaderElection({
  nodeId,
  registry: electionRegistry,
  resourceId: 'room-controller',  // one leader per cluster
  ttlMs: 10_000,
  renewIntervalMs: 3_000,
});

await election.start();

if (election.isLeader()) {
  // This node is the room controller — handle global room lifecycle.
}

election.on('leader-changed', ({ leaderId }) => {
  console.log(`New room controller: ${leaderId}`);
});
```

**Use case:** One node must coordinate room lifecycle (create, archive, cleanup). Leader election picks that node. If it dies, a new leader is elected within `ttlMs`.

### Step 6: Wire ConnectionRegistry with allowReconnect

```ts
import { ConnectionRegistry } from 'distributed-core';

const connReg = new ConnectionRegistry({
  registry: connRegistry,
  nodeId,
  allowReconnect: true,   // clients can reconnect after node failure
  reconnectWindowMs: 30_000,
});

// Client connects:
await connReg.register('client-alice', { metadata: { roomId: 'room-01' } });

// Client disconnects (hard close):
await connReg.unregister('client-alice');

// Client reconnects to a different node after Node A dies:
// Node B calls connReg.register('client-alice', ...) again.
// With allowReconnect: true, Node B accepts the reconnect and resumes session.
```

**What `allowReconnect: true` does:** Without it, a second `register('client-alice')` throws an error (duplicate connection). With it, the registry allows the reconnect, evicts the old connection, and lets the new node take over.

### Step 7: Wire BackpressureController for stats firehose

```ts
import { BackpressureController } from 'distributed-core';

interface StatsPacket {
  clientId: string;
  roomId: string;
  timestamp: number;
  bytesReceived: number;
  bytesSent: number;
}

const statsFirehose = new BackpressureController<StatsPacket>({
  maxPending: 200,           // drop stats when >200 pending
  onDrop: (packet) => {
    metrics.increment('stats.dropped', { room: packet.roomId });
  },
  batchSize: 50,             // process 50 packets at a time
  intervalMs: 100,           // drain every 100ms
});

statsFirehose.on('batch', async (batch: StatsPacket[]) => {
  // Batch-publish to PubSub — 1 round-trip for 50 packets
  await pubsub.publish('room-stats-batch', batch);

  // Or write to time-series DB (InfluxDB, TimescaleDB):
  // await db.batchInsert('room_stats', batch);
});

// In your media-packet handler (runs at 100 Hz per client):
setInterval(() => {
  for (const participant of room.participants) {
    statsFirehose.enqueue({
      clientId: participant.id,
      roomId: room.id,
      timestamp: Date.now(),
      bytesReceived: participant.stats.bytesReceived,
      bytesSent: participant.stats.bytesSent,
    });
  }
}, 10); // 100 Hz
```

**Result:** 50 clients × 100 Hz = 5,000 packets/sec → batched into ~50 PubSub publishes/sec (100 packets per publish). Event loop stays responsive, memory bounded.

### Step 8: Start everything

```ts
await routingSync.start();
await lockSync.start();
await router.start();
autoReclaim.start();
await election.start();
await lock.start();
statsFirehose.start();
```

**Order matters:** sync adapters before routers/locks so mutations propagate. Election after lock registry is synced.

## Comparison to entity-ownership-reclaim pattern (cluster-collab)

| Aspect | cluster-collab | live-video |
|---|---|---|
| **Update frequency** | ~10 Hz per counter | ~100 Hz per client (5,000 Hz aggregate) |
| **Backpressure** | Not needed | BackpressureController required |
| **Exclusive ownership** | ResourceRouter only | ResourceRouter + DistributedLock for transcoder |
| **Leader election** | Not used | ClusterLeaderElection for room controller |
| **Reconnect handling** | Simple (client re-subscribes) | `allowReconnect: true` for seamless failover |
| **Registries** | 2 (routing, connections) | 4 (routing, connections, locks, election) |
| **Primitives composed** | 9 | 12 |

**Key insight:** Both examples compose the same primitives. The difference is degree, not kind. If your workload is low-frequency, use the cluster-collab pattern. If it's high-frequency or needs exclusive locks, add the live-video primitives incrementally.

## Failure scenarios

### Node dies while holding a lock

**What happens:**
1. Node A holds exclusive lock on `transcoder-stream-X` (via DistributedLock).
2. Node A dies before releasing the lock.
3. Lock TTL expires after `ttlMs` (default 10s).
4. Node B calls `lock.tryAcquire('transcoder-stream-X')` and succeeds (lock is now expired).

**Result:** The transcoder resumes on Node B after a delay equal to `ttlMs`. To minimize failover latency, tune `ttlMs` down (but not below `renewIntervalMs * 2` or you risk spurious expiry under CPU pressure).

### Backpressure controller drops stats

**What happens:**
1. 50 clients at 100 Hz generate 5,000 packets/sec.
2. Downstream PubSub is slow (network congestion, CPU saturation).
3. BackpressureController's pending queue exceeds `maxPending`.
4. Excess packets are dropped; `onDrop` callback fires.

**Result:** Graceful degradation. Stats are lossy by design — better to drop a few packets than to OOM or starve the event loop. Monitor `stats.dropped` metric to detect overload.

### Leader dies mid-coordination

**What happens:**
1. Node A is the elected room controller (via ClusterLeaderElection).
2. Node A dies before completing a room-create operation.
3. Leader lease expires after `ttlMs`.
4. Node B becomes the new leader (first to re-propose wins).

**Result:** Room-create operation is lost. The library does NOT provide automatic operation replay — consumers must implement idempotent retry at the application layer (e.g. client retries room-create, new leader sees duplicate and returns existing room).

## Observability

**Metrics to track:**
- `stats.enqueued_total` — total packets enqueued into BackpressureController.
- `stats.dropped_total` — packets dropped due to backpressure (label by room/client).
- `stats.batch_size` — histogram of batch sizes sent to PubSub (tune `batchSize` based on P95).
- `lock.acquired_total` — total lock acquisitions (label by resource).
- `lock.failed_total` — failed `tryAcquire` calls (contention indicator).
- `election.leader_changed_total` — leader election changes (should be low; high value = flapping).

**Events to emit:**
- `'transcoder.up'` / `'transcoder.down'` — when a node acquires/releases a transcoder lock.
- `'leader-changed'` — from ClusterLeaderElection.
- `'stats.batch-processed'` — from BackpressureController `batch` event.

## When to split registries vs. share one

**Split (4 registries) when:**
- Each primitive has independent lifecycle (different start/stop timing).
- Lock CAS operations must not race with routing mutations.
- You need separate PubSub topics for different registry types (lock-sync vs. entity-sync).

**Share (1 registry) when:**
- All primitives start/stop together.
- You're okay with one primitive's `stop()` affecting all others.
- You control the primitive lifecycle and can call `registry.stop()` manually instead of relying on ConnectionRegistry/DistributedLock to do it.

**Future library improvement:** A "registry namespace" abstraction where multiple primitives share one EntityRegistry but operate in separate namespaces (e.g. `registry.namespace('locks')`, `registry.namespace('routing')`) would reduce this boilerplate while preserving isolation.

## Cross-references

- **Full working example:** `examples/live-video/run.ts` + `LiveVideoNode.ts` + `StatsFirehose.ts`.
- **Base pattern:** [`entity-ownership-reclaim.md`](./entity-ownership-reclaim.md) — read this first if you haven't.
- **Job queue pattern:** [`job-queue.md`](./job-queue.md) — uses BackpressureController for visibility-timeout heartbeats.
- **BackpressureController:** `src/messaging/BackpressureController.ts`.
- **DistributedLock:** `src/cluster/locks/DistributedLock.ts`.
- **ClusterLeaderElection:** `src/cluster/locks/ClusterLeaderElection.ts`.
- **ConnectionRegistry:** `src/connections/ConnectionRegistry.ts`.
