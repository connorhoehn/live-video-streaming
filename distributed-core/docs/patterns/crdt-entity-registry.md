# CRDT Entity Registry

`CrdtEntityRegistry` is a last-write-wins (LWW) entity registry. It
implements the same `EntityRegistry` interface as the in-memory and
WAL-backed variants, but resolves concurrent mutations using a per-node
logical clock instead of strict single-owner exclusivity.

## When to use

| Registry type | Semantics | When to choose |
|---|---|---|
| `InMemoryEntityRegistry` | Strict ownership; first claim wins | Rooms, sessions — must be owned by exactly one node |
| `WriteAheadLogEntityRegistry` | Strict ownership + crash durability | Same as in-memory, but ownership survives restarts |
| **`CrdtEntityRegistry`** | **LWW merge; concurrent claims converge** | **Replicated metadata, soft ownership, conflict-free state** |
| `RaftEntityRegistry` | Linearisable; Raft quorum required | Strong consistency required — cannot accept LWW |

Use `CrdtEntityRegistry` when:
- Multiple nodes may concurrently update the same entity (e.g. service
  registration, capability metadata)
- You need conflict-free eventual consistency across network partitions
- You don't need strict exclusive ownership

Do **not** use it when exclusive ownership is a correctness requirement
(use the resource-routing pattern instead).

---

## Construction

```ts
import { CrdtEntityRegistry } from 'distributed-core';
import type { CrdtRegistryOptions } from 'distributed-core';

const registry = new CrdtEntityRegistry('node-1', {
  tombstoneTTLMs: 60_000,         // GC tombstones after 60 s (default: ∞)
  compactionIntervalMs: 30_000,   // tombstone + updateLog sweep cadence (default: 60 s)
  updateLogRetentionMs: 120_000,  // evict updateLog entries after 2 min (default: ∞)
});

await registry.start(); // starts compaction timer
```

### Zone-aware tombstone TTL

Cross-AZ partitions outlast intra-AZ blips. Pass a function to use different
TTLs per remote zone so cross-zone tombstones live longer:

```ts
import { ZoneTopology } from 'distributed-core';
import type { ZoneAwareTombstoneTTL } from 'distributed-core';

const zoneTTL: ZoneAwareTombstoneTTL = ({ remoteZone, localZone }) =>
  remoteZone === localZone ? 30_000 : 5 * 60_000; // 30 s intra-zone, 5 min cross-zone

const registry = new CrdtEntityRegistry('node-1', {
  tombstoneTTLMs: zoneTTL,
  zoneTopology,   // required when using function form
});
```

Without `zoneTopology`, the function form falls back to a constant 60 s.

### Via EntityRegistryFactory

```ts
import { EntityRegistryFactory } from 'distributed-core';

const registry = EntityRegistryFactory.createCRDT('node-1', {
  tombstoneTTLMs: 60_000,
});
// or using the generic factory:
const registry2 = EntityRegistryFactory.create({
  type: 'crdt',
  nodeId: 'node-1',
  crdtOptions: { tombstoneTTLMs: 60_000 },
});
```

---

## Entity operations

The API is identical to other `EntityRegistry` implementations:

```ts
// Claim / propose an entity
const record = await registry.proposeEntity('room:42', { name: 'Lobby' });

// Read
const entity = registry.getEntity('room:42');    // EntityRecord | null
const local = registry.getLocalEntities();        // all on this node

// Update metadata
await registry.updateEntity('room:42', { name: 'Lobby v2' });

// Transfer ownership to another node
await registry.transferEntity('room:42', 'node-2');

// Release (soft delete — creates a tombstone)
await registry.releaseEntity('room:42');

// Sync adapter feed — changes since a given version
const updates = registry.getUpdatesAfter(lastVersion); // EntityUpdate[]

// Bulk state import (e.g. for node bootstrap)
await registry.importSnapshot(snapshot);
```

---

## Wiring cross-node sync — EntityRegistrySyncAdapter

`CrdtEntityRegistry` is local by default. To replicate state across nodes, wire
`EntityRegistrySyncAdapter` with a `PubSubManager` and start it alongside the
registry:

```ts
import {
  CrdtEntityRegistry,
  EntityRegistrySyncAdapter,
  PubSubManager,
} from 'distributed-core';

const registry = new CrdtEntityRegistry(nodeId, { tombstoneTTLMs: 60_000 });
const adapter  = new EntityRegistrySyncAdapter(registry, pubsub, nodeId, {
  topic: 'entity-sync',   // all nodes subscribe to the same topic
});

await registry.start();
await adapter.start();

// When this node mutates the registry, the adapter publishes the EntityUpdate.
// When another node publishes an update, the adapter applies it locally.
```

All nodes in the cluster run the same code. The adapter automatically skips
messages it published itself (`meta.publisherNodeId === localNodeId`).

### Observing sync errors

Publish/apply failures are logged by default. To handle them programmatically:

```ts
adapter.on('sync:error', ({ phase, topic, error }) => {
  logger.error(`Entity sync failed`, { phase, topic, error });
  metrics.counter('entity.sync.errors', { phase }).inc();
});
```

Set `silentErrors: true` in the config to suppress the default
`defaultLogger.error` output (useful in tests where PubSub is a stub).

### Metrics

Pass a `MetricsRegistry` to record publish + apply counts:

```ts
const adapter = new EntityRegistrySyncAdapter(registry, pubsub, nodeId, {
  topic: 'entity-sync',
  metrics,   // records sync.publish.count{phase} and sync.error.count{phase}
});
```

### Lifecycle

`adapter.start()` subscribes to the topic and wires registry event listeners.
`adapter.stop()` unsubscribes and removes listeners — safe to call multiple
times.

```ts
// On graceful shutdown:
await adapter.stop();
await registry.stop();
```

---

## LWW merge on remote update

When `EntityRegistrySyncAdapter` delivers a remote update, the registry
resolves conflicts via logical timestamp:

```ts
// Called by the sync adapter — consumers typically don't call this directly
const changed = await registry.applyRemoteUpdate(update);
// true  → local state advanced
// false → incoming update was stale (local logical clock >= incoming)
```

Conflict resolution rules:
1. **Higher logical timestamp wins.** The incoming update's version (used
   as the logical clock value) is compared against the local entry.
2. **Tie-break by `nodeId`.** Lexicographically higher `nodeId` wins when
   logical clocks are equal. This is deterministic across all replicas.
3. **Tombstone beats any live entry.** A DELETE from any node permanently
   removes an entity (within the tombstone TTL). A subsequent CREATE/UPDATE
   with a lower logical timestamp is silently dropped.

---

## Tombstone TTL and resurrection window

Tombstones prevent out-of-order CREATE/UPDATE operations from resurrecting
deleted entities. But tombstones consume memory. Trading one off against
the other:

- **`tombstoneTTLMs: Infinity` (default)** — perfect resurrection prevention;
  unbounded tombstone memory. Acceptable for most use cases where entity
  churn is low.
- **Finite `tombstoneTTLMs`** — tombstones are eventually GC'd. After TTL
  elapses, a delayed CREATE for a deleted entity *will* resurrect it. Only
  use finite TTL if you can tolerate this resurrection window.

The compaction sweep (every `compactionIntervalMs`) evicts tombstones whose
`deletedAt` wall-clock age exceeds the effective TTL.

---

## Lifecycle and shutdown

```ts
await registry.start();
// ... use ...
await registry.stop(); // cancels compaction timer
```

---

## See also

- `src/cluster/entity/CrdtEntityRegistry.ts` — LWW merge algorithm
- `src/cluster/entity/EntityRegistryFactory.ts` — factory for all 4 variants
- `docs/patterns/entity-ownership-reclaim.md` — strict single-owner pattern
- `docs/patterns/entity-registry-bootstrapper.md` — cold-start sync for CRDT and other registries
- `docs/patterns/resource-routing.md` — routing requests to owning nodes
