# U12 — Schema registry (general-purpose)

## Goal

Ship a versioned schema registry interface + in-memory reference + JSON Schema validator. **General-purpose**: any consumer (event bus, RPC payloads, queue messages, KV values) can use it. Not coupled to EventBridge or any specific routing system.

## Why

Multiple future consumers want validation infrastructure for their payloads. Centralizing it as a primitive avoids each spin-off reinventing schema storage + validator wiring.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U12 (LAW)
2. `src/messaging/EventBus.ts` — pattern for typed payloads (consumer of validation)
3. `src/messaging/handoff/QueueStore.ts` — interface + reference impl pattern to mirror

## Files to create

### Source
- `src/messaging/schema/SchemaRegistry.ts` — interfaces (`SchemaRegistry`, `SchemaValidator`, etc.)
- `src/messaging/schema/InMemorySchemaRegistry.ts` — reference impl
- `src/messaging/schema/JsonSchemaValidator.ts` — JSON Schema reference validator
- `src/messaging/schema/index.ts` — barrel

### Tests
- `test/unit/messaging/schema/InMemorySchemaRegistry.unit.test.ts`
- `test/unit/messaging/schema/JsonSchemaValidator.unit.test.ts`
- `test/unit/messaging/schema/SchemaRegistryContract.unit.test.ts` — contract suite for consumer impls

### Public exports
Add to `src/index.ts`: `SchemaRegistry`, `InMemorySchemaRegistry`, `SchemaValidator`, `JsonSchemaValidator`, `SchemaName`, `SchemaVersion`, `SchemaHandle`, `RegisteredSchema`, `RegisterOptions`, `EvolveOptions`, `ValidationResult`, `ValidationError`.

## Concrete signatures
Lift from `00-system-context.md` § U12 verbatim.

## Implementation notes

### `InMemorySchemaRegistry`
- Backed by `Map<SchemaName, RegisteredSchema[]>` (versions newest first within each name).
- `register(name, schema, opts)`:
  - If `opts.version` given: insert at that version; throw if exists.
  - Else: auto-increment from latest; default starting version = 1.
- `evolve(name, schema, opts)`:
  - Look up latest version. If absent: same as `register`.
  - Else: validator's `checkCompat(prev, next, mode)` is consulted (default mode: `'backward'`). If incompatible: throw.
  - Auto-increment version, store.
- `validate(handle, payload)`: look up, delegate to validator.
- `versions(name)`: return all versions (newest first).

### `JsonSchemaValidator`

Two paths:
1. If `ajv` is in node_modules: use it. Detect via `try { require('ajv'); }`.
2. Otherwise: minimal hand-rolled validator covering `type`, `properties`, `required`, `enum`, `pattern`, `items`, `additionalProperties`. Enough for common cases; for full JSON-Schema users will install ajv.

Don't HARD-DEPEND on ajv — mark it optional. The hand-rolled fallback must work without it.

`checkCompat`:
- `'none'`: always returns ok
- `'backward'`: check that all `required` fields in `prev` are still required in `next` (so old writers' payloads are still valid)
- `'forward'`: check that all `required` in `next` are still required in `prev` (so new payloads are still readable by old readers)
- `'full'`: both backward AND forward

### Contract test suite

`SchemaRegistryContract.unit.test.ts` exports `runSchemaRegistryContractTests(name, factory)` parameterized so consumer impls can self-test. Library calls it for `InMemorySchemaRegistry`.

## Test plan

### `InMemorySchemaRegistry.unit.test.ts`
- Register a schema; `get(handle)` returns it
- Auto-version assigns 1, 2, 3 on successive `evolve` calls
- Pinned `version: 5` in `register` works; re-pinning the same version throws
- `versions(name)` returns newest first
- `evolve` with compatMode=`backward` and breaking change throws; with `'none'` succeeds
- `validate` delegates to validator: passes returns `{ok: true}`; failures return errors
- Look up by handle for an unknown name returns null

### `JsonSchemaValidator.unit.test.ts`
- `type: 'object'` with `properties` + `required`: valid payloads pass, missing required fails
- `type: 'string'` with `pattern`: passes/fails by regex
- `type: 'array'` with `items`: each item validated
- `enum`: valid value passes, invalid fails
- `checkCompat('backward')`: removing a required field is backward-incompatible
- `checkCompat('backward')`: adding an OPTIONAL field is backward-compatible
- `checkCompat('forward')`: mirror logic
- ajv-or-fallback: tests work whether or not ajv is installed

### `SchemaRegistryContract.unit.test.ts`
Parameterized:
- Register / get / validate round-trip
- Versioning (auto-increment)
- Evolution with compat modes
- Validation error structure: errors carry `path` and `message`

## Acceptance
- [ ] All listed unit tests pass
- [ ] Contract tests pass against `InMemorySchemaRegistry`
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks
- [ ] Library does NOT add `ajv` as a runtime dependency — must be optional / detected at runtime

## Out of scope
- Avro / Protobuf validators — interface allows them, but we don't ship them
- Schema persistence — in-memory ref only
- Cross-cluster schema sync — defer
- EventBridge / specific messaging coupling — REJECT explicitly. The registry is general-purpose.
- Wire-format encoding / decoding — separate concern

## Dispatch context

```
Implement U12 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U12-schema-registry.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U12 is LAW)
2. docs/specs/library-expansion-2/phases/U12-schema-registry.md

CRITICAL: this registry is GENERAL-PURPOSE. NOT EventBridge-coupled. Any
consumer (event bus, RPC payloads, queue messages, KV values) can use it.
Do not couple to EventBus or any specific messaging system.

ajv is OPTIONAL — detect at runtime, fall back to hand-rolled validator.
Library does NOT add ajv as a runtime dependency.

Worktree is your absolute working dir. Don't expand scope.
```
