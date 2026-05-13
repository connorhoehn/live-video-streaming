# Type Registries

The library ships two lightweight schema registries that pair with larger
subsystems: `ResourceTypeRegistry` for cluster resources and
`EntityTypeRegistry` for entity IDs. Both follow the same pattern — register
a type definition once at startup, then validate instances at write time.

---

## ResourceTypeRegistry

`ResourceTypeRegistry` stores `ResourceTypeDefinition` objects keyed by type
name. It is the central schema store consumed by `ResourceTopologyManager`
and `ObservabilityManager` when registering capacity constraints and placement
rules.

### Construction and lifecycle

```ts
import { ResourceTypeRegistry } from 'distributed-core';

const registry = new ResourceTypeRegistry();

await registry.start();
// → marks as started; throws NotStartedError on registerResourceType before start

await registry.stop();
// → clears all registered types; emits 'registry:stopped'
```

### Registering types

```ts
import type { ResourceTypeDefinition } from 'distributed-core';

registry.registerResourceType({
  typeName: 'game-session',
  defaultReplicationFactor: 2,
  defaultShardingStrategy: 'consistent-hash',
  capacityLimits: {
    maxInstancesPerNode: 100,
    maxConnectionsPerInstance: 50,
  },
  placementConstraints: {
    allowedZones: ['us-east-1a', 'us-east-1b'],
    affinityRules: ['game-server'],
    antiAffinityRules: ['batch-worker'],
  },
});
// Throws ConflictError if 'game-session' is already registered
```

### Reading types

```ts
// By name
const def = registry.getResourceType('game-session');
// → ResourceTypeDefinition | undefined

// Existence check
const exists = registry.hasResourceType('game-session');  // boolean

// All registered types
const all = registry.getAllResourceTypes();  // ResourceTypeDefinition[]

// Filtered subset
const cached = registry.getResourceTypesByFilter(
  (def) => def.capacityLimits?.maxConnectionsPerInstance !== undefined,
);
```

### Removing types

```ts
const removed = registry.unregisterResourceType('game-session');
// → true if it existed; emits 'resource-type:unregistered'
```

### Events

```ts
registry.on('registry:started', () => { });
registry.on('registry:stopped', () => { });
registry.on('resource-type:registered', (def: ResourceTypeDefinition) => { });
registry.on('resource-type:unregistered', (typeName: string) => { });
```

---

## EntityTypeRegistry

`EntityTypeRegistry` validates entity metadata against type-specific rules
keyed by entity ID **prefix**. It is permissive by default — entities whose
ID does not match any registered prefix pass validation automatically.

Pairs with `EntityRegistry` to gate metadata writes before they are gossiped
to peers.

### Construction

```ts
import { EntityTypeRegistry } from 'distributed-core';
import type { EntityTypeDefinition, EntityTypeValidator } from 'distributed-core';

const typeReg = new EntityTypeRegistry();
// No start/stop — stateless except for the registered type map
```

### Registering types

```ts
// Simple required-fields check
typeReg.register({
  prefix: 'user:',
  description: 'User accounts',
  requiredFields: ['name', 'email'],
});

// Custom validator function
const positiveNumberValidator: EntityTypeValidator =
  (meta) => typeof meta.capacity === 'number' && meta.capacity > 0
    ? true
    : 'capacity must be a positive number';

typeReg.register({
  prefix: 'room:',
  description: 'Chat rooms',
  requiredFields: ['name'],
  validator: positiveNumberValidator,
});
// Throws if 'room:' is already registered
```

### Validating metadata

```ts
const result = typeReg.validate('room:42', { name: 'Lobby', capacity: 50 });
// → { valid: true }

const bad = typeReg.validate('room:42', { name: 'Lobby', capacity: -1 });
// → { valid: false, error: 'capacity must be a positive number' }

const missing = typeReg.validate('room:42', {});
// → { valid: false, error: 'Missing required field "name" for entity type "room:"' }

// Entity with no matching prefix → always valid
const untyped = typeReg.validate('session:abc', { anything: true });
// → { valid: true }
```

Validation order: **required fields first**, then **custom validator**. The
first failure short-circuits and returns an error string.

### Lookup helpers

```ts
// Find the definition for a given entity ID (by prefix match)
const def = typeReg.getTypeForEntity('room:42');
// → EntityTypeDefinition | undefined

// Look up by prefix directly
const def = typeReg.getType('room:');

// All registered prefixes
const prefixes = typeReg.getRegisteredPrefixes();  // string[]
```

### Removing types

```ts
const removed = typeReg.unregister('room:');
// → true if it existed
```

---

## Operational notes

- **`ResourceTypeRegistry` requires `start()` before use.** `registerResourceType`
  throws `NotStartedError` if called before `start()`. `stop()` clears all
  registered types — re-register after a restart.
- **`EntityTypeRegistry` has no lifecycle.** It is always ready to use.
  Register types at module initialization time before any entities are written.
- **Both registries use prefix matching, not exact ID matching.** For
  `EntityTypeRegistry`, the prefix `'room:'` matches any entity whose ID starts
  with `'room:'`. For `ResourceTypeRegistry`, the key is an exact `typeName`
  string (no prefix semantics).
- **Validator return type matters.** `EntityTypeValidator` must return `true`
  (not any truthy value) for a passing result. Returning a non-`true` value
  is treated as an error message string.
- **Registration is not idempotent.** Both registries throw on duplicate
  registration (`ConflictError` for resources, `Error` for entity types).
  Check `hasResourceType` / `getType` before re-registering across hot-reload
  scenarios.
