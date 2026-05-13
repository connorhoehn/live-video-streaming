# Cluster Scope

Use `ClusterScope` when multiple service domains share the same cluster node
and need isolated namespaces. A scope is a thin proxy that prefixes every lock
ID, resource ID, entity ID, and election group ID with `domain:`, so two
domains using the key `'room-123'` never collide.

Obtain a scope from `Cluster.scope(domain)` — no construction needed.

## When to use

| Scenario | Guidance |
|---|---|
| One node runs rooms AND transcoders | `cluster.scope('rooms')` + `cluster.scope('transcoders')` |
| Multiple domains share one `EntityRegistry` | Scopes prefix all entity IDs; no cross-domain visibility |
| Subscribe to ownership events for one domain only | `scope.on('ownership:gained', ...)` — filtered and stripped |
| Avoid threading four raw deps into every service | Scope replaces `router` + `registry` + `rebalanceManager` + `nodeId` |

## Obtaining a scope

```ts
const roomsScope = cluster.scope('rooms');
const transcoderScope = cluster.scope('transcoders');
```

Each call returns a new `ClusterScope` instance with independent subscription
tracking. Two scopes for the same domain string are independent objects and do
not share subscription state.

## Resource ownership

```ts
// Claim ownership of 'room-123' — stored internally as 'rooms:room-123'
const handle = await roomsScope.claim('room-123');

// Route a request — finds the owner of 'rooms:room-123'
const target = await roomsScope.route('room-123');
// target.isLocal → true/false

// Test whether this node owns it
const local = roomsScope.isLocal('room-123');

// Release — removes 'rooms:room-123' from the router
await roomsScope.release('room-123');
```

All IDs passed to the scope are un-prefixed. The prefix is applied internally
and stripped from results — callers never see `'rooms:room-123'`.

## Locks

```ts
// ScopedLock: all lockIds prefixed with 'rooms'
await roomsScope.lock.acquire('room-123');
await roomsScope.lock.release('room-123');
```

`roomsScope.lock` is a `ScopedLock` — identical to calling
`cluster.lock.acquire('rooms:room-123')` directly, but lets callers use
un-prefixed IDs throughout.

## Elections

```ts
// Leader election within the 'rooms' domain — groupId becomes 'rooms:allocator'
const election = roomsScope.election('allocator');
await election.run(async () => {
  // Only one node in the cluster runs this at a time
  await runRoomAllocator();
});
```

Elections are cached per `(domain, groupId)` pair — repeated calls with the
same `groupId` return the same `ClusterLeaderElection` instance.

## Entity lookup

```ts
// Read 'rooms:room-123' from the registry; entityId is rewritten to 'room-123'
const record = roomsScope.getEntity('room-123');
// record?.entityId === 'room-123' (prefix stripped)
// null if no entity exists at 'rooms:room-123'
```

## Subscribing to events

`ClusterScope` filters the underlying registry and rebalance-manager event
streams to only events in this domain, stripping the prefix from the payload
before calling your handler:

```ts
// Entity events
roomsScope.on('entity:created', (record) => {
  // record.entityId is 'room-123', not 'rooms:room-123'
  roomCache.set(record.entityId, record.metadata);
});

roomsScope.on('entity:deleted', (record) => {
  roomCache.delete(record.entityId);
});

// Ownership events (requires rebalanceManager to be attached)
roomsScope.on('ownership:gained', (payload) => {
  // payload.resourceId is 'room-123', not 'rooms:room-123'
  activateRoom(payload.resourceId);
});

roomsScope.on('ownership:lost', (payload) => {
  deactivateRoom(payload.resourceId);
});

// Unsubscribe
roomsScope.off('entity:created', myHandler);
```

**Available events:**

| Event | Filtered by | Payload stripped |
|---|---|---|
| `entity:created` | `entityId` starts with `domain:` | `entityId` prefix removed |
| `entity:updated` | `entityId` starts with `domain:` | `entityId` prefix removed |
| `entity:deleted` | `entityId` starts with `domain:` | `entityId` prefix removed |
| `entity:transferred` | `entityId` starts with `domain:` | `entityId` prefix removed |
| `ownership:gained` | `resourceId` starts with `domain:` | `resourceId` prefix removed |
| `ownership:lost` | `resourceId` starts with `domain:` | `resourceId` prefix removed |

## Ownership events require RebalanceManager

`scope.on('ownership:gained')` and `scope.on('ownership:lost')` throw at
subscription time if no `RebalanceManager` is attached to the cluster:

```ts
// Before subscribing to ownership events:
cluster.attachRebalanceManager(rebalanceManager);
// Then start the manager
await rebalanceManager.start();
```

This failure is intentional — misconfiguration surfaces immediately at wiring
time rather than as silently-dropped events.

## Operational notes

- **Scopes are stateless proxies.** They add no lifecycle — no `start()` or
  `stop()`. The underlying `Cluster` handles lifecycle.
- **`off()` must match the same handler reference.** Call `scope.off(event,
  myHandler)` with the same function reference passed to `on()`. Anonymous
  arrow functions registered as handlers cannot be removed.
- **`on()` is idempotent per handler.** Registering the same handler for the
  same event twice installs it only once. The second call is a no-op.
- **Two scopes do not share subscription state.** Each scope instance has its
  own wrapper map. Unsubscribing via one scope instance does not affect another
  scope instance, even for the same domain string.
- **Prefix isolation is by convention.** The underlying registry sees the full
  `domain:id` keys. Do not mix prefixed and un-prefixed access to the same
  registry — always go through the scope for scoped domains.
