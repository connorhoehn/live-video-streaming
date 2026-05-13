# Config Manager

Use `ConfigManager` to read and write cluster-wide configuration values that
need to propagate to every node automatically. Backed by the `EntityRegistry`
gossip layer — a `set()` on one node reaches all peers without any additional
transport wiring.

Each key must be `register()`ed with a type validator and a default value
before it can be read or written. `get()` returns the default until a value
has been explicitly `set()`.

## When to use

| Scenario | Guidance |
|---|---|
| Feature flag that all nodes must see | `register` + `set` — gossip handles propagation |
| Live-reload threshold (e.g. rate limit, batch size) | `watch(key, handler)` — react the instant a peer writes |
| Snapshot all live config values for a status endpoint | `getSnapshot()` |
| Validate config writes at the boundary | Supply a `validator` in `ConfigKeyDefinition` |
| Audit who changed a key and when | `ConfigChangeEvent.sourceNodeId` + `timestamp` |

## Construction

```ts
import { ConfigManager } from 'distributed-core';

const config = new ConfigManager(entityRegistry, {
  localNodeId: cluster.localNodeId,
  entityPrefix: 'config:',   // optional; default 'config:'
  metrics: metricsRegistry,  // optional
});

await config.start();
// → listens for entity:created / entity:updated / entity:deleted on the registry
```

Call `config.stop()` on shutdown to detach the entity listeners.

## Defining keys

Register each config key with its type, default value, and validator before
reading or writing it:

```ts
config.register<number>({
  key: 'rate-limit',
  defaultValue: 100,
  description: 'Max requests per second per node',
  validator: (v): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0,
});

config.register<boolean>({
  key: 'feature-x',
  defaultValue: false,
  validator: (v): v is boolean => typeof v === 'boolean',
});
```

`register()` is idempotent when called with identical `validator` and
`defaultValue`. It throws if the same key is re-registered with different
values (guards against mismatched module initialization order).

## Reading and writing

```ts
// Read — returns default until a value has been set
const limit: number = config.get<number>('rate-limit');

// Write — validates then propagates via EntityRegistry gossip
await config.set<number>('rate-limit', 200);

// Reset to default (removes the entity from the registry)
await config.clear('rate-limit');
```

`set()` throws `ConfigValidationError` when the value fails the registered
validator, and `UnknownConfigKeyError` when the key hasn't been registered.
`get()` throws `UnknownConfigKeyError` for unregistered keys.

## Watching for changes

```ts
// Per-key watcher — returns an unsubscribe function
const unsub = config.watch<number>('rate-limit', (event) => {
  // event: { key, oldValue, newValue, sourceNodeId, timestamp }
  rateLimiter.setLimit(event.newValue);
  logger.info('rate-limit changed', {
    from: event.oldValue,
    to: event.newValue,
    by: event.sourceNodeId,
  });
});

// Later
unsub();   // deregisters the handler

// Watch all keys
const unsubAll = config.watchAll((event) => {
  audit.record(event);
});
```

`watch` and `watchAll` fire on any change that reaches this node via gossip —
including changes made by remote peers. The `sourceNodeId` field identifies
which node committed the write.

`ConfigManager` also emits a `'change'` event on the EventEmitter interface
for callers that prefer `on`:

```ts
config.on('change', (event: ConfigChangeEvent) => { ... });
```

## Snapshot and introspection

```ts
// All registered key names
const keys = config.getRegisteredKeys();

// Current values for all registered keys (uses defaults for unset keys)
const snapshot = config.getSnapshot();
// → { 'rate-limit': 200, 'feature-x': false, ... }
```

`getSnapshot()` is suitable for `/config` status endpoints and operator
dashboards.

## Error handling

```ts
import {
  ConfigValidationError,
  UnknownConfigKeyError,
} from 'distributed-core';

try {
  await config.set('rate-limit', -5);
} catch (err) {
  if (err instanceof ConfigValidationError) {
    // value failed the registered validator
  }
  if (err instanceof UnknownConfigKeyError) {
    // key was never registered
  }
}
```

## Metrics

When `metrics` is supplied:

| Metric | Labels | Meaning |
|---|---|---|
| `config.set.count` | `{key}` | Successful `set()` calls |
| `config.delete.count` | `{key}` | Successful `clear()` calls that removed an entry |
| `config.validation.failure.count` | `{key}` | `ConfigValidationError` thrown from `set()` |

## Operational notes

- **Register before read/write.** Both `get()` and `set()` throw
  `UnknownConfigKeyError` for keys that haven't been passed to `register()`.
  Call `register()` at module initialization time, before `start()` is called.
- **Gossip propagation is eventually consistent.** A `set()` call on node A
  propagates to node B on the next gossip round. Watchers on B fire when the
  `EntityRegistry` delivers the update — typically within hundreds of
  milliseconds in a healthy cluster.
- **`oldValue` in the change event is best-effort.** The current implementation
  does not track the previous value on remote-originated changes; `oldValue`
  may be `undefined` even when a prior value existed. Do not rely on it for
  rollback logic.
- **Config keys survive node restarts when the EntityRegistry is durable.**
  With `InMemoryEntityRegistry` (tests), values disappear on restart. For
  persistent config, use a Raft-backed or KVStore-backed `EntityRegistry`.
- **`entityPrefix` isolates namespaces.** Multiple `ConfigManager` instances
  sharing the same `EntityRegistry` must use distinct prefixes to avoid
  key collisions.
