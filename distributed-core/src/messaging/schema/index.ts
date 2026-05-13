/**
 * Schema registry (U12 / v0.9.0).
 *
 * General-purpose versioned schema registry — interfaces, an in-memory
 * reference, and a JSON Schema validator that uses `ajv` when available
 * and falls back to a small hand-rolled validator otherwise.
 *
 * The registry is intentionally NOT coupled to EventBus/EventBridge or
 * any specific messaging system. Any consumer (event bus, RPC payloads,
 * queue messages, KV values, …) can use it.
 */

export type {
  SchemaRegistry,
  SchemaValidator,
  SchemaName,
  SchemaVersion,
  SchemaHandle,
  Schema,
  RegisteredSchema,
  RegisterOptions,
  EvolveOptions,
  ValidationResult,
  ValidationError,
} from './SchemaRegistry';

export { InMemorySchemaRegistry } from './InMemorySchemaRegistry';
export type { InMemorySchemaRegistryOptions } from './InMemorySchemaRegistry';

export { JsonSchemaValidator } from './JsonSchemaValidator';
export type { JsonSchemaValidatorOptions } from './JsonSchemaValidator';
