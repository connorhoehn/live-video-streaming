/**
 * Wire envelope for any encoded CRDT or CRDT-adjacent payload.
 *
 * Versioned to allow future format changes without breaking old
 * snapshots. Type-tagged so a polymorphic decoder (e.g., a
 * SnapshotManager loading mixed types) can route to the right
 * decoder.
 *
 * IMPORTANT: this format is now part of the public wire contract.
 * Bumping the version requires a documented migration in
 * `docs/MIGRATIONS.md` (create it if needed).
 */
export interface CrdtEnvelope<TBody = unknown> {
  /** Schema discriminator. Always 'distributed-core/crdt/v1' for now. */
  schema: 'distributed-core/crdt/v1';
  /** Type tag, e.g., 'GCounter', 'PNCounter', 'CausalContext'. */
  type: string;
  /** Format version specific to the type. Bump when the type's body shape changes. */
  formatVersion: number;
  /** The type-specific body. */
  body: TBody;
}

/**
 * Stable schema discriminator. Bumping this is a hard wire-format break
 * and requires a migration plan covering all persisted snapshots.
 */
export const CRDT_ENVELOPE_SCHEMA = 'distributed-core/crdt/v1' as const;

/**
 * Wrap a type-specific body in the standard CRDT envelope and serialize.
 */
export function encodeEnvelope<TBody>(
  type: string,
  formatVersion: number,
  body: TBody,
): string {
  const env: CrdtEnvelope<TBody> = {
    schema: CRDT_ENVELOPE_SCHEMA,
    type,
    formatVersion,
    body,
  };
  return JSON.stringify(env);
}

/**
 * Decode + validate. Throws if schema mismatch, type mismatch, or
 * format-version mismatch. Returns the validated body.
 *
 * Callers that legitimately need to handle multiple types or versions
 * should use {@link peekEnvelope} first to discriminate.
 */
export function decodeEnvelope<TBody>(
  s: string,
  expectedType: string,
  expectedFormatVersion: number,
): TBody {
  const env = JSON.parse(s) as CrdtEnvelope<TBody>;
  if (env.schema !== CRDT_ENVELOPE_SCHEMA) {
    throw new Error(`Unknown CRDT envelope schema: ${env.schema}`);
  }
  if (env.type !== expectedType) {
    throw new Error(
      `CRDT type mismatch: expected ${expectedType}, got ${env.type}`,
    );
  }
  if (env.formatVersion !== expectedFormatVersion) {
    throw new Error(
      `CRDT format version mismatch for ${env.type}: expected v${expectedFormatVersion}, got v${env.formatVersion}`,
    );
  }
  return env.body;
}

/**
 * Polymorphic decode — peek at the type tag and format version without
 * committing to a specific type. Useful for SnapshotManager-style loaders
 * that route a serialized payload to the right type-specific decoder.
 *
 * Throws on schema mismatch (unknown envelope shape). Does not validate
 * the body — that is the caller's responsibility once the type is known.
 */
export function peekEnvelope(s: string): { type: string; formatVersion: number } {
  const env = JSON.parse(s) as CrdtEnvelope;
  if (env.schema !== CRDT_ENVELOPE_SCHEMA) {
    throw new Error(`Unknown CRDT envelope schema: ${env.schema}`);
  }
  return { type: env.type, formatVersion: env.formatVersion };
}
