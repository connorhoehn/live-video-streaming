# Pattern — entity ownership with auto-reclaim on node failure

How to compose EntityRegistry + EntityRegistrySyncAdapter + ResourceRouter + AutoReclaimPolicy to build a multi-node service where resources are exclusively owned by one node, and surviving nodes automatically reclaim orphaned resources when a node dies.

This is the canonical pattern for distributed state (counters, sessions, rooms, pipelines) that must be owned by exactly one node but should survive node failures without operator intervention.

## When to use this pattern

**Use this when:**
- Resources (sessions, rooms, pipelines) must be owned by exactly one node at a time for correctness (no split-brain).
- Node failures should trigger automatic failover — surviving nodes compete to adopt orphaned resources.
- Cross-node visibility matters: all nodes need to know "who owns what" to route requests correctly.
- You're building on top of distributed-core and already have a PubSub bus (Redis, in-memory, etc.).

**Don't use this when:**
- Resources can be replicated (CRDT-friendly state) — you don't need exclusive ownership.
- Manual failover is acceptable — AutoReclaimPolicy adds complexity if you're fine with operator-driven recovery.
- Your cluster is single-node only — the primitives work, but the cross-node sync is wasted.

## Primitives composed

| Primitive | Role |
|---|---|
| **EntityRegistry** | Local authoritative store for "who owns what" on this node's view. |
| **EntityRegistrySyncAdapter** | Bridges the registry to PubSub so local mutations (claim/release) propagate to all nodes. |
| **ResourceRouter** | High-level API: "which node owns X?", claim, release, route-to-owner. Emits `resource:orphaned` on node death. |
| **AutoReclaimPolicy** | Listens for `resource:orphaned` events, applies jittered delay, and proposes reclaim to avoid thundering-herd. |
| **ConnectionRegistry** (optional) | Tracks which clients are connected to each node; useful for evicting stale client state on failover. |
| **EventBus** (optional) | Cluster-wide event stream for observability (claim, release, reclaim, eviction). |
| **MetricsRegistry** (optional) | Counters/gauges for resource.claim.count, session.evicted.count, router.orphaned.count. |

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                       PubSub Bus                             │
│          (Redis / in-memory / any pub/sub transport)         │
└───────────┬──────────────────────────────────┬───────────────┘
            │                                  │
            ▼                                  ▼
  ┌─────────────────────┐          ┌─────────────────────┐
  │     Node A          │          │     Node B          │
  │  ┌──────────────┐   │          │  ┌──────────────┐   │
  │  │EntityRegistry│   │◄─sync───►│  │EntityRegistry│   │
  │  └──────┬───────┘   │          │  └──────┬───────┘   │
  │         │           │          │         │           │
  │  ┌──────▼────────┐  │          │  ┌──────▼────────┐  │
  │  │ResourceRouter │  │          │  │ResourceRouter │  │
  │  └──────┬────────┘  │          │  └──────┬────────┘  │
  │         │           │          │         │           │
  │  ┌──────▼──────────┐│          │  ┌──────▼──────────┐│
  │  │AutoReclaimPolicy││          │  │AutoReclaimPolicy││
  │  └─────────────────┘│          │  └─────────────────┘│
  └─────────────────────┘          └─────────────────────┘

When Node B dies:
1. PubSub bus drops Node B's subscriptions
2. Node A's router.handleNodeLeft('node-B') emits resource:orphaned
3. Node A's AutoReclaimPolicy waits (jittered 50-300ms) then proposes reclaim
4. Node A's EntityRegistry updates → sync publishes to bus → all nodes see new owner
```

## Code example — cluster-collab pattern

The `examples/cluster-collab/` demo composes 9 primitives into a working multi-node collaborative counter service. Below is the core wiring (simplified from `CollabNode.ts`).

### Step 1: Create the registries

```ts
import { EntityRegistryFactory } from 'distributed-core';

const registry = EntityRegistryFactory.createMemory(nodeId);
const connRegistry = EntityRegistryFactory.createMemory(`${nodeId}-conn`);
```

**Why two registries?** ConnectionRegistry internally calls `registry.stop()` during teardown. If you shared one registry between ResourceRouter and ConnectionRegistry, stopping ConnectionRegistry would pull the registry out from under the router mid-teardown. Separation prevents lifecycle interference.

### Step 2: Wire EntityRegistrySyncAdapter

```ts
import { EntityRegistrySyncAdapter } from 'distributed-core';

const sync = new EntityRegistrySyncAdapter(
  registry,
  pubsub,     // your PubSub instance (Redis / in-memory / etc.)
  nodeId,
  { topic: 'entity-sync' },
);
```

**What it does:** local mutations (claim/release) are published to the `entity-sync` topic; remote messages are applied back to the registry. With one adapter, every primitive reading the same registry automatically gets cross-node visibility.

### Step 3: Create ResourceRouter

```ts
import { ResourceRouter } from 'distributed-core';

const router = new ResourceRouter(nodeId, registry, clusterManager, {
  metrics: metricsRegistry,
});
```

**Inputs:**
- `nodeId` — this node's stable identifier.
- `registry` — the EntityRegistry from Step 1.
- `clusterManager` — must implement `getMembership()` to enumerate alive nodes. Used for placement decisions and failure detection.
- `metrics` (optional) — emits `resource.claim.count`, `router.orphaned.count`, etc.

### Step 4: Wire AutoReclaimPolicy

```ts
import { AutoReclaimPolicy } from 'distributed-core';

const autoReclaim = new AutoReclaimPolicy({
  router,
  placement: router.placement,  // default is LocalPlacement; override for geo-affinity
  minJitterMs: 50,               // jitter prevents thundering-herd
  maxJitterMs: 300,
});
```

**What it does:** listens to `router.on('resource:orphaned', ...)` events. When a node dies, the router emits one orphaned event per resource that node owned. AutoReclaimPolicy waits a random delay (jitter) then calls `router.proposeEntity(resourceId)` to claim it. The first node to claim wins (atomic CAS in the registry).

### Step 5: Start everything

```ts
await sync.start();
await router.start();
autoReclaim.start();
```

**Order matters:** sync must start before router so registry mutations propagate. Router must start before AutoReclaimPolicy so the `resource:orphaned` listener is active.

### Step 6: Handle node failure

```ts
// When your failure detector (or k8s watch, or heartbeat timeout) detects
// that node-B has left:
router.handleNodeLeft('node-B');
```

**What happens:**
1. `router.handleNodeLeft('node-B')` scans the registry for all resources owned by `node-B`.
2. For each resource, emits `resource:orphaned` event with `{ resourceId, previousOwner: 'node-B' }`.
3. AutoReclaimPolicy on all surviving nodes hears the event, waits jitter, proposes reclaim.
4. First node to propose wins (atomic CAS); losers see the resource is already claimed and back off.

## Optional: DistributedSession for resource state

ResourceRouter only tracks ownership (who owns X). To attach state to each resource (e.g. counter value, room participants), compose with DistributedSession:

```ts
import { DistributedSession } from 'distributed-core';

interface CounterState {
  count: number;
  modifiedBy: string;
}

interface CounterUpdate {
  kind: 'inc' | 'dec' | 'reset';
  by?: number;
  clientId: string;
}

const session = new DistributedSession<CounterState, CounterUpdate>({
  registry,
  defaultState: () => ({ count: 0, modifiedBy: 'none' }),
  applyUpdate: (state, update) => {
    switch (update.kind) {
      case 'inc': return { count: state.count + (update.by ?? 1), modifiedBy: update.clientId };
      case 'dec': return { count: state.count - (update.by ?? 1), modifiedBy: update.clientId };
      case 'reset': return { count: 0, modifiedBy: update.clientId };
    }
  },
  ttlMs: 60_000,  // evict idle counters after 60s
});
```

**Integration with ResourceRouter:**
- When a client wants to modify `counter-alpha`, call `router.getOwner('counter-alpha')` to find the owning node.
- Route the update to that node.
- On the owning node, call `session.apply('counter-alpha', update)` to mutate local state.

## Optional: SharedStateManager for cross-node subscribe/apply

If clients on Node A need to subscribe to a counter owned by Node B (cross-node pub/sub for real-time updates):

```ts
import { SharedStateManager } from 'distributed-core';

const stateMgr = new SharedStateManager<CounterState, CounterUpdate>({
  session,
  pubsub,
  eventBus,
  nodeId,
  topic: 'counter-updates',
});

// Client on Node A subscribes to a counter owned by Node B:
await stateMgr.subscribe('counter-beta', clientId);
// SharedStateManager routes the subscribe request to Node B via PubSub.
// Node B adds the subscription and fan-outs future updates to all subscribers.

// Apply an update (if local owner):
await stateMgr.applyUpdate('counter-beta', { kind: 'inc', by: 5, clientId });
```

**Cost:** two PubSub round-trips per subscribe (request + ack), one PubSub publish per update (fan-out). For high-frequency updates (>100 Hz), consider batching or local-only updates with periodic sync.

## Failure scenarios

### Node dies mid-update

**What happens:**
1. Node B dies while holding the lease on `counter-alpha`.
2. `router.handleNodeLeft('node-B')` on Node A and Node C emit `resource:orphaned` for `counter-alpha`.
3. AutoReclaimPolicy on Node A wins the race (lower jitter), claims `counter-alpha`.
4. Node A's session has no local state for `counter-alpha` (it was owned by Node B).
5. Next update to `counter-alpha` on Node A calls `session.apply(...)`, which sees no local state, calls `defaultState()`, and starts fresh.

**Result:** the counter resets to 0. To preserve state across failover, add persistence (e.g. write state to Redis/DynamoDB on every update; on reclaim, read from store before applying first update).

### Split-brain (network partition)

**Scenario:** Node A and Node B can both talk to the PubSub bus, but each thinks the other is dead.

**What happens:**
1. Node A's `handleNodeLeft('node-B')` tries to reclaim `counter-beta` (previously owned by Node B).
2. Node B is still alive and still owns `counter-beta` per its own registry view.
3. EntityRegistrySyncAdapter publishes Node A's claim to the PubSub bus.
4. Node B receives the claim, sees a conflict (it still owns `counter-beta`), and **retains ownership** (last-write-wins with registry version vector).

**Result:** the node with the highest registry version wins. If you need strict linearizability (no split-brain ever), use Raft-backed EntityRegistry instead of in-memory + sync adapter.

### AutoReclaimPolicy disabled

If you don't wire AutoReclaimPolicy, orphaned resources stay unowned until:
- An operator manually calls `router.proposeEntity(resourceId)` on a surviving node, OR
- A client retries the request and the router's placement strategy assigns it to a new node.

This is acceptable if failover latency doesn't matter (e.g. dev/test environments).

## Observability

Wire MetricsRegistry and EventBus to track reclaim behavior:

```ts
import { MetricsRegistry, EventBus } from 'distributed-core';

const metrics = new MetricsRegistry(nodeId);
const eventBus = new EventBus<{ 'resource:reclaimed': { resourceId: string; newOwner: string } }>();

// In your AutoReclaimPolicy wrapper (or manually after router.proposeEntity):
eventBus.emit('resource:reclaimed', { resourceId: 'counter-alpha', newOwner: nodeId });
metrics.increment('resource.reclaim.count', { resource: resourceId });
```

**Useful metrics:**
- `resource.claim.count` — total claims (includes initial + reclaims).
- `router.orphaned.count` — total orphaned events (one per resource per dead node).
- `resource.reclaim.count` — subset of claims that were reclaims (not initial placements).
- `session.evicted.count` — sessions evicted due to TTL expiry (idle resources).

## Cross-references

- **Full working example:** `examples/cluster-collab/run.ts` + `CollabNode.ts`.
- **High-frequency variant:** `examples/live-video/` composes the same primitives with BackpressureController for 100 Hz stats (see [`high-frequency-backpressure.md`](./high-frequency-backpressure.md)).
- **EntityRegistry API:** `src/cluster/entity/types.ts`.
- **EntityRegistrySyncAdapter:** `src/cluster/entity/EntityRegistrySyncAdapter.ts`.
- **ResourceRouter:** `src/routing/ResourceRouter.ts`.
- **AutoReclaimPolicy:** `src/routing/AutoReclaimPolicy.ts`.
- **DistributedSession:** `src/cluster/sessions/DistributedSession.ts`.
- **SharedStateManager:** `src/gateway/state/SharedStateManager.ts`.
