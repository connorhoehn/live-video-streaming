# Rebalance Manager

Use `RebalanceManager` as the single orchestrator for cluster-wide resource
rebalancing. It composes `RebalancePolicy` (proactive redistribution) and
`AutoReclaimPolicy` (reactive orphan reclaim) under one lifecycle, adds an
interval-based trigger, and emits `ownership:gained` / `ownership:lost` events
so the local node knows when it should activate or deactivate handling for a
resource.

For the individual primitives and their configuration knobs see
`docs/patterns/rebalance-policy.md`.

## When to use

| Scenario | Guidance |
|---|---|
| New service: need full rebalance coverage | `RebalanceManager` — one constructor, one event surface |
| Already wired RebalancePolicy + AutoReclaimPolicy | Consider migrating to `RebalanceManager`; existing wiring still works |
| React to owning a resource (presence, session hydration) | `manager.on('ownership:gained')` |
| Explicit rebalance trigger (e.g. after config change) | `manager.rebalanceNow()` |
| Ops: confirm rebalance fired and why | `manager.on('rebalance:triggered')` with `reason` |

## Construction

```ts
import { RebalanceManager } from 'distributed-core';

const manager = new RebalanceManager(router, cluster, {
  autoRebalanceIntervalMs: 30_000,    // 0 = disable periodic trigger
  rebalancePolicy: {
    strategy: 'count',                // 'count' | 'weight'
    trigger: 'member-joined',
    threshold: 1,
  },
  autoReclaimPolicy: {
    enabled: true,
    delayMs: 5_000,                   // wait before reclaiming orphans
  },
  resourceRegistry,   // optional — required for ownership:gained/lost events
  metrics,            // optional — registers rebalance.triggered.count + .duration_ms
});
```

`resourceRegistry` is required if you want `ownership:gained` / `ownership:lost`
events. Without it, only the pass-through policy events fire.

## Start and stop

```ts
// Start orchestration (idempotent)
await manager.start();

// With ownership seeding: pre-populate owner cache from registry before
// subscriptions fire — so the first migration has a non-null previousOwnerId
await manager.start({ seedOwnership: true });

// Stop and detach all listeners
await manager.stop();
```

`seedOwnership: true` does an O(n) walk of the registry at start-time. Use it
when you need accurate `previousOwnerId` on the very first observed migration —
for example, in a cold-start that inherits an existing ownership picture.

## Listening to ownership changes

The `ownership:gained` and `ownership:lost` events are the primary consumer
hook — they fire whenever this node's ownership of a resource changes:

```ts
manager.on('ownership:gained', ({ resourceId, resourceType, newOwnerId, previousOwnerId, timestamp }) => {
  // This node became owner — activate presence, hydrate session, start handler
  roomStore.activate(resourceId);
  logger.info('ownership gained', { resourceId, previousOwnerId });
});

manager.on('ownership:lost', ({ resourceId, resourceType, newOwnerId }) => {
  // This node lost ownership — deactivate gracefully
  roomStore.deactivate(resourceId);
});
```

`previousOwnerId` is `null` when the manager has not yet observed a prior owner
(first migration after start without `seedOwnership`).

## Manual rebalance trigger

```ts
// Explicit pass — reason appears on rebalance:triggered
await manager.rebalanceNow('manual');

// Reasons: 'manual' | 'member-joined' | 'member-left' | 'interval' | 'topology-recommendation'
```

`rebalanceNow` is a no-op when the manager is not started.

## Events reference

| Event | Payload | Meaning |
|---|---|---|
| `ownership:gained` | `OwnershipChangePayload` | Local node became resource owner |
| `ownership:lost` | `OwnershipChangePayload` | Local node lost resource ownership |
| `rebalance:triggered` | `{ reason }` | A rebalance pass was kicked off |
| `rebalance:completed` | `{ reason, durationMs }` | Pass finished |
| `rebalance:transferred` | (from policy) | A resource was transferred |
| `rebalance:skipped` | (from policy) | No transfer needed |
| `rebalance:failed` | (from policy) | Transfer failed |
| `reclaim:succeeded` | (from AutoReclaimPolicy) | Orphan reclaimed |
| `reclaim:failed` | (from AutoReclaimPolicy) | Reclaim attempt failed |

The manager re-emits all `rebalance:*` and `reclaim:*` events from the
underlying policies untouched — a single subscription point for all rebalance
observability.

## Operational notes

- **`resourceRegistry` is optional but impactful.** Without it, `ownership:gained`
  / `ownership:lost` don't fire. Pass it if any code in your service needs to
  know "do I own this resource right now?"
- **Periodic timer is `.unref()`d.** The interval does not keep the process
  alive. Set `autoRebalanceIntervalMs: 0` to disable entirely.
- **`stop()` awaits in-flight passes.** If a rebalance is running when `stop()`
  is called, the stop returns after the pass completes.
- **Bring-your-own policies.** Pass pre-constructed policies via
  `config.policies.rebalance` / `.autoReclaim` if you need to share policy
  instances or control their lifecycle independently.
