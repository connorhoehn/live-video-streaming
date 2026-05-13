# Pattern: SchemaRegistry

**Primitives:** `InMemorySchemaRegistry`, `JsonSchemaValidator`,
`SchemaRegistry`, `SchemaValidator`

**When to use:** You publish events or queue messages that evolve over
time and need to ensure backward compatibility — old consumers can still
read new messages, and new consumers can still read old messages. Wire
`SchemaRegistry` at every `publish()` or `enqueue()` call site so schema
drift is caught at registration time, not at runtime after a consumer
fails.

The registry is **not** coupled to any specific messaging primitive —
use it with `EventBus`, `BatchedQueue`, `HintedHandoffQueue`, or any
other component that carries typed payloads.

---

## Quick start

```typescript
import { InMemorySchemaRegistry, JsonSchemaValidator } from 'distributed-core';

const registry = new InMemorySchemaRegistry({
  validator: new JsonSchemaValidator(),  // default; can omit
});

// Register a schema — auto-increments version to 1
const v1 = registry.register('user.created', {
  type: 'object',
  required: ['userId', 'email'],
  properties: {
    userId: { type: 'string' },
    email:  { type: 'string', format: 'email' },
  },
  additionalProperties: false,
});
// v1 = { name: 'user.created', version: 1 }
```

---

## Validating at publish time

```typescript
// Before publishing to EventBus / queue:
const payload = { userId: 'u1', email: 'alice@example.com' };
const result = registry.validate(v1, payload);

if (!result.ok) {
  // result.errors: [{ path: 'email', message: 'must match format "email"' }]
  throw new Error(`schema validation failed: ${JSON.stringify(result.errors)}`);
}

await bus.publish('user.created', payload);
```

Publish-time validation catches shape regressions the moment they're
introduced, not when a downstream consumer fails.

---

## Schema evolution — backward compat enforcement

Use `evolve()` to register a new version. Pass `compatMode: 'backward'`
(default) to require that new consumers can read old messages:

```typescript
// v2 adds an optional field — backward compatible
const v2 = registry.evolve('user.created', {
  type: 'object',
  required: ['userId', 'email'],
  properties: {
    userId:    { type: 'string' },
    email:     { type: 'string', format: 'email' },
    createdAt: { type: 'number' },  // optional — old messages missing it are still valid
  },
  additionalProperties: false,
}, { compatMode: 'backward' });
// v2 = { name: 'user.created', version: 2 }

// Breaking change — would throw CompatibilityError:
// registry.evolve('user.created', { /* removes required 'email' */ }, { compatMode: 'backward' });
```

Compat modes:
| Mode | Guarantee |
|---|---|
| `'none'` | No check — always allowed |
| `'backward'` (default) | New schema can validate messages written with the old schema |
| `'forward'` | Old schema can validate messages written with the new schema |
| `'full'` | Both backward AND forward |

---

## Lookup and version history

```typescript
// Look up a specific version
const registered = registry.get({ name: 'user.created', version: 1 });
// registered.schema, registered.handle, registered.registeredAtMs

// All versions for a name (newest first)
const versions = registry.versions('user.created');
// [{ handle: { name, version: 2 }, ... }, { handle: { name, version: 1 }, ... }]

// Latest version
const latest = registry.versions('user.created')[0];
```

---

## Pinning an explicit version

Auto-increment is the default. Pin a version when migrating from an
external registry or enforcing alignment across services:

```typescript
registry.register('order.placed', orderSchema, { version: 3 });
// Throws if version 3 is already registered for 'order.placed'
```

---

## Pluggable validators

`JsonSchemaValidator` is the built-in. For Avro, Protobuf, or
structural TypeScript validators, implement `SchemaValidator`:

```typescript
import type { SchemaValidator, ValidationResult } from 'distributed-core';

class StructuralValidator implements SchemaValidator {
  validate(schema: unknown, payload: unknown): ValidationResult {
    // schema is whatever you passed to register() — e.g. a Zod schema
    const result = (schema as ZodSchema).safeParse(payload);
    if (result.success) return { ok: true };
    return {
      ok: false,
      errors: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  }

  checkCompat(prev: unknown, next: unknown, mode: string): ValidationResult {
    // Implement Avro/Protobuf compat check here, or return { ok: true }
    // for schema languages that don't have a standard compat check.
    return { ok: true };
  }
}

const registry = new InMemorySchemaRegistry({
  validator: new StructuralValidator(),
});
```

---

## Wiring at the queue layer

Register schemas at startup; validate at every enqueue:

```typescript
// At startup
const SCHEMA = registry.register('job.task', taskSchema);

// At enqueue
async function enqueueTask(task: TaskPayload) {
  const check = registry.validate(SCHEMA, task);
  if (!check.ok) throw new TypeError(`invalid task payload: ${JSON.stringify(check.errors)}`);
  await queue.enqueue(task);
}

// At dequeue — validate the other direction (consumer may be older)
const CONSUMER_SCHEMA = registry.get({ name: 'job.task', version: 1 })!;
async function processTask(raw: unknown) {
  const check = registry.validate(CONSUMER_SCHEMA.handle, raw);
  if (!check.ok) {
    await dlq.put(raw, { lastError: 'schema-mismatch' });
    return;
  }
  await handle(raw as TaskPayload);
}
```

---

## Durable registry

`InMemorySchemaRegistry` loses registrations on restart. For durable
registries, implement `SchemaRegistry` on your own KV or database:

```typescript
import type { SchemaRegistry, SchemaHandle, RegisteredSchema } from 'distributed-core';

class RedisSchemaRegistry implements SchemaRegistry {
  constructor(private readonly redis: RedisClient) {}

  async register(name, schema, opts = {}): Promise<SchemaHandle> {
    // Auto-increment version, persist to Redis hash
    // ...
  }
  // implement get, versions, validate, evolve
}
```

The interface contract is the integration point — the registry is
identical from the caller's perspective regardless of backing store.

---

## See also

- `src/messaging/schema/SchemaRegistry.ts` — interface + compat modes
- `src/messaging/schema/InMemorySchemaRegistry.ts` — reference impl
- `src/messaging/schema/JsonSchemaValidator.ts` — JSON Schema validator
- `docs/patterns/event-bus.md` — EventBus publish/subscribe
- `docs/patterns/batched-queue.md` — queue-level payload validation
- `docs/patterns/envelope.md` — Envelope type tag for message routing
