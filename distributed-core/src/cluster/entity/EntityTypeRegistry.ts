/**
 * EntityTypeRegistry — lightweight schema registration and metadata validation
 * for entity types.
 *
 * Users register type definitions (keyed by prefix) with optional required-field
 * checks and/or a custom validator function.  Validation is permissive by
 * default: entities whose ID does not match any registered prefix pass
 * validation automatically.
 */

/**
 * Validator function: returns `true` if metadata is valid, or a string error
 * message if invalid.
 */
export type EntityTypeValidator = (metadata: Record<string, any>) => true | string;

export interface EntityTypeDefinition {
  /** Entity type name (used as entityId prefix, e.g. "user:" -> entityIds like "user:123") */
  prefix: string;
  /** Human-readable description */
  description?: string;
  /** Validator function for metadata */
  validator?: EntityTypeValidator;
  /** Required metadata keys (simple structural check) */
  requiredFields?: string[];
}

export class EntityTypeRegistry {
  private types = new Map<string, EntityTypeDefinition>();

  /** Register an entity type. Prefix must be unique. */
  register(definition: EntityTypeDefinition): void {
    if (this.types.has(definition.prefix)) {
      throw new Error(`Entity type with prefix "${definition.prefix}" is already registered`);
    }
    this.types.set(definition.prefix, definition);
  }

  /** Unregister an entity type. */
  unregister(prefix: string): boolean {
    return this.types.delete(prefix);
  }

  /** Get the type definition for a given entity ID (by matching prefix). */
  getTypeForEntity(entityId: string): EntityTypeDefinition | undefined {
    for (const [prefix, def] of this.types) {
      if (entityId.startsWith(prefix)) return def;
    }
    return undefined;
  }

  /** Get a registered type definition by prefix. */
  getType(prefix: string): EntityTypeDefinition | undefined {
    return this.types.get(prefix);
  }

  /** Get all registered type prefixes. */
  getRegisteredPrefixes(): string[] {
    return Array.from(this.types.keys());
  }

  /**
   * Validate metadata for a given entity ID against its registered type.
   * Returns `{ valid: true }` or `{ valid: false, error: string }`.
   * If no type is registered for the entity, returns `{ valid: true }` (permissive by default).
   */
  validate(entityId: string, metadata?: Record<string, any>): { valid: true } | { valid: false; error: string } {
    const typeDef = this.getTypeForEntity(entityId);
    if (!typeDef) return { valid: true };

    const meta = metadata ?? {};

    // Check required fields
    if (typeDef.requiredFields) {
      for (const field of typeDef.requiredFields) {
        if (!(field in meta)) {
          return { valid: false, error: `Missing required field "${field}" for entity type "${typeDef.prefix}"` };
        }
      }
    }

    // Run custom validator
    if (typeDef.validator) {
      const result = typeDef.validator(meta);
      if (result !== true) {
        return { valid: false, error: result };
      }
    }

    return { valid: true };
  }
}
