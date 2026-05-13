/**
 * Versioned schema registry (U12 / v0.9.0).
 *
 * General-purpose validation infrastructure: stores schemas under a
 * namespaced `name + version` triple and validates payloads against a
 * registered handle. Any consumer (event bus, RPC payloads, queue
 * messages, KV values, …) can use it; the registry is intentionally NOT
 * coupled to EventBus, EventBridge, or any specific messaging system.
 *
 * The library does NOT impose a schema language. The reference validator
 * uses JSON Schema; consumers can plug Avro / Protobuf / structural-typed
 * validators by implementing `SchemaValidator`.
 *
 * Reference implementation: `InMemorySchemaRegistry` (in-memory only —
 * persistence is out of scope for U12). Consumers needing durability
 * implement `SchemaRegistry` themselves on top of their existing
 * infrastructure.
 */

/** Namespaced schema name. */
export type SchemaName = string;

/** Schema body — opaque to the registry, interpreted by the validator. */
export type Schema = unknown;

/** Monotonically-increasing version within a `SchemaName`. */
export type SchemaVersion = number;

/** Stable handle to a registered (name, version) pair. */
export interface SchemaHandle {
  readonly name: SchemaName;
  readonly version: SchemaVersion;
}

/** A schema that has been registered, plus metadata. */
export interface RegisteredSchema {
  readonly handle: SchemaHandle;
  readonly schema: Schema;
  readonly registeredAtMs: number;
}

export interface RegisterOptions {
  /** Pin to an explicit version; default: auto-increment. */
  version?: SchemaVersion;
}

export interface EvolveOptions {
  /** Compat mode the validator should enforce. Default: 'backward'. */
  compatMode?: 'none' | 'backward' | 'forward' | 'full';
}

/** Per-error structure returned by validators. */
export interface ValidationError {
  /** Dotted/bracketed JSON path to the offending field (empty string for root). */
  readonly path: string;
  /** Human-readable description. */
  readonly message: string;
}

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: readonly ValidationError[] };

/**
 * Pluggable validator. The library ships `JsonSchemaValidator` as the
 * reference implementation; consumers can supply their own (Avro,
 * Protobuf, structural, etc.) by implementing this interface.
 */
export interface SchemaValidator {
  /** Validate `payload` against `schema`. */
  validate(schema: Schema, payload: unknown): ValidationResult;

  /**
   * Optional compat-check: does `next` evolve from `prev` under the given
   * mode? If a validator does not implement this, the registry treats the
   * `'none'` mode as ok and any other mode as incompatible.
   */
  checkCompat?(
    prev: Schema,
    next: Schema,
    mode: EvolveOptions['compatMode'],
  ): ValidationResult;
}

/**
 * Versioned schema registry.
 *
 * Implementations MUST:
 *   - Store schemas under a (`name`, `version`) pair.
 *   - Auto-increment `version` per `name` when none is pinned.
 *   - Return `versions(name)` newest-first.
 *   - Throw on attempts to register a name+version that already exists.
 */
export interface SchemaRegistry {
  /** Register a schema. Returns a stable handle. */
  register(
    name: SchemaName,
    schema: Schema,
    opts?: RegisterOptions,
  ): SchemaHandle;

  /** Look up a schema by handle. Returns null when unknown. */
  get(handle: SchemaHandle): RegisteredSchema | null;

  /** All versions for a name, newest first. Empty array when unknown. */
  versions(name: SchemaName): readonly RegisteredSchema[];

  /** Validate a payload against a handle. */
  validate(handle: SchemaHandle, payload: unknown): ValidationResult;

  /**
   * Register a new version of an existing name. Backward-compat is
   * enforced via the validator's `checkCompat` (when implemented).
   */
  evolve(
    name: SchemaName,
    schema: Schema,
    opts?: EvolveOptions,
  ): SchemaHandle;
}
