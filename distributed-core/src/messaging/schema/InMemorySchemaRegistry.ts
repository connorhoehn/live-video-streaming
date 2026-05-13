/**
 * In-memory reference implementation of `SchemaRegistry` (U12).
 *
 * Backed by a `Map<SchemaName, RegisteredSchema[]>` where each name's
 * version array is stored newest-first. Suitable for tests and consumers
 * that don't need durability across process restarts. For durable
 * registries, implement `SchemaRegistry` directly on top of your existing
 * infrastructure (the interface is the integration point).
 *
 * No I/O; all methods are synchronous.
 */

import type {
  SchemaRegistry,
  SchemaName,
  SchemaVersion,
  Schema,
  SchemaHandle,
  RegisteredSchema,
  RegisterOptions,
  EvolveOptions,
  SchemaValidator,
  ValidationResult,
} from './SchemaRegistry';
import { JsonSchemaValidator } from './JsonSchemaValidator';

export interface InMemorySchemaRegistryOptions {
  /** Validator used by `validate()` and `evolve()`'s compat checks. */
  validator?: SchemaValidator;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

export class InMemorySchemaRegistry implements SchemaRegistry {
  private readonly byName = new Map<SchemaName, RegisteredSchema[]>();
  private readonly validator: SchemaValidator;
  private readonly now: () => number;

  constructor(opts: InMemorySchemaRegistryOptions = {}) {
    this.validator = opts.validator ?? new JsonSchemaValidator();
    this.now = opts.now ?? (() => Date.now());
  }

  register(
    name: SchemaName,
    schema: Schema,
    opts: RegisterOptions = {},
  ): SchemaHandle {
    const list = this.byName.get(name) ?? [];

    let version: SchemaVersion;
    if (opts.version !== undefined) {
      if (list.some((r) => r.handle.version === opts.version)) {
        throw new Error(
          `SchemaRegistry: ${name}@${opts.version} already registered`,
        );
      }
      version = opts.version;
    } else if (list.length === 0) {
      version = 1;
    } else {
      // newest-first; latest is index 0
      version = list[0].handle.version + 1;
    }

    const entry: RegisteredSchema = {
      handle: { name, version },
      schema,
      registeredAtMs: this.now(),
    };

    // Insert preserving newest-first by version.
    const next = [...list];
    let inserted = false;
    for (let i = 0; i < next.length; i++) {
      if (entry.handle.version > next[i].handle.version) {
        next.splice(i, 0, entry);
        inserted = true;
        break;
      }
    }
    if (!inserted) next.push(entry);

    this.byName.set(name, next);
    return entry.handle;
  }

  get(handle: SchemaHandle): RegisteredSchema | null {
    const list = this.byName.get(handle.name);
    if (!list) return null;
    return list.find((r) => r.handle.version === handle.version) ?? null;
  }

  versions(name: SchemaName): readonly RegisteredSchema[] {
    const list = this.byName.get(name);
    return list ? [...list] : [];
  }

  validate(handle: SchemaHandle, payload: unknown): ValidationResult {
    const found = this.get(handle);
    if (!found) {
      return {
        ok: false,
        errors: [
          {
            path: '',
            message: `unknown schema: ${handle.name}@${handle.version}`,
          },
        ],
      };
    }
    return this.validator.validate(found.schema, payload);
  }

  evolve(
    name: SchemaName,
    schema: Schema,
    opts: EvolveOptions = {},
  ): SchemaHandle {
    const list = this.byName.get(name) ?? [];
    if (list.length === 0) {
      // No prior version — same as register (auto-version 1).
      return this.register(name, schema);
    }

    const mode = opts.compatMode ?? 'backward';
    const prev = list[0]; // newest

    const compat: ValidationResult = this.validator.checkCompat
      ? this.validator.checkCompat(prev.schema, schema, mode)
      : mode === 'none'
        ? { ok: true }
        : {
            ok: false,
            errors: [
              {
                path: '',
                message: `validator does not implement checkCompat; mode '${mode}' rejected`,
              },
            ],
          };

    if (!compat.ok) {
      const detail = compat.errors
        .map((e) => `${e.path || '<root>'}: ${e.message}`)
        .join('; ');
      throw new Error(
        `SchemaRegistry: incompatible evolution of ${name} under '${mode}': ${detail}`,
      );
    }

    return this.register(name, schema);
  }
}
