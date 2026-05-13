/**
 * JSON Schema reference validator (U12).
 *
 * Two execution paths:
 *   1. If `ajv` is present in node_modules, use it for full JSON-Schema
 *      coverage.
 *   2. Otherwise fall back to a small hand-rolled validator that covers
 *      the common keywords: `type`, `properties`, `required`, `enum`,
 *      `pattern`, `items`, `additionalProperties`, `minimum`, `maximum`,
 *      `minLength`, `maxLength`.
 *
 * The library MUST NOT depend on `ajv` at runtime — the hand-rolled
 * fallback works without it. Consumers wanting full JSON-Schema semantics
 * install `ajv` themselves.
 *
 * `checkCompat` runs entirely on the structural shape of the schemas and
 * does not depend on ajv:
 *   - 'none':     always ok
 *   - 'backward': every required field in `prev` is required in `next`
 *                 (old writers' payloads still validate)
 *   - 'forward':  every required field in `next` is required in `prev`
 *                 (new payloads still readable by old readers)
 *   - 'full':     both backward AND forward
 */

import type {
  Schema,
  SchemaValidator,
  ValidationError,
  ValidationResult,
  EvolveOptions,
} from './SchemaRegistry';

/** Minimal Ajv shape we rely on; avoids importing ajv types. */
interface AjvLike {
  compile(schema: unknown): (data: unknown) => boolean;
}

interface AjvErrorLike {
  instancePath?: string;
  dataPath?: string;
  message?: string;
  schemaPath?: string;
  keyword?: string;
  params?: Record<string, unknown>;
}

interface AjvValidateFn {
  (data: unknown): boolean;
  errors?: AjvErrorLike[] | null;
}

export interface JsonSchemaValidatorOptions {
  /**
   * Force the implementation path. Useful for tests and for consumers who
   * want predictable behavior regardless of whether ajv is installed.
   *   - 'auto'     (default): use ajv if available, else fallback
   *   - 'ajv':     require ajv; throws at construction if missing
   *   - 'fallback': always use the hand-rolled validator
   */
  mode?: 'auto' | 'ajv' | 'fallback';
}

export class JsonSchemaValidator implements SchemaValidator {
  private readonly ajv: AjvLike | null;

  constructor(opts: JsonSchemaValidatorOptions = {}) {
    const mode = opts.mode ?? 'auto';
    if (mode === 'fallback') {
      this.ajv = null;
    } else {
      const ajv = tryLoadAjv();
      if (mode === 'ajv' && !ajv) {
        throw new Error(
          "JsonSchemaValidator: mode='ajv' but the 'ajv' package is not installed",
        );
      }
      this.ajv = ajv;
    }
  }

  validate(schema: Schema, payload: unknown): ValidationResult {
    if (this.ajv) {
      return validateWithAjv(this.ajv, schema, payload);
    }
    const errors: ValidationError[] = [];
    validateNode(schema, payload, '', errors);
    return errors.length === 0 ? { ok: true } : { ok: false, errors };
  }

  checkCompat(
    prev: Schema,
    next: Schema,
    mode: EvolveOptions['compatMode'] = 'backward',
  ): ValidationResult {
    if (mode === 'none') return { ok: true };

    const prevReq = requiredFields(prev);
    const nextReq = requiredFields(next);
    const errors: ValidationError[] = [];

    if (mode === 'backward' || mode === 'full') {
      // Every required in prev must remain required in next.
      for (const f of prevReq) {
        if (!nextReq.has(f)) {
          errors.push({
            path: f,
            message: `required field '${f}' removed (backward-incompatible)`,
          });
        }
      }
    }

    if (mode === 'forward' || mode === 'full') {
      // Every required in next must have been required in prev.
      for (const f of nextReq) {
        if (!prevReq.has(f)) {
          errors.push({
            path: f,
            message: `new required field '${f}' added (forward-incompatible)`,
          });
        }
      }
    }

    return errors.length === 0 ? { ok: true } : { ok: false, errors };
  }
}

// ─── ajv path ────────────────────────────────────────────────────────────

function tryLoadAjv(): AjvLike | null {
  try {
    // Use dynamic require so the bundle doesn't pull ajv in. We use
    // eval('require') to defeat static analysis from bundlers that would
    // otherwise complain about the missing optional dep.
     
    const req = eval('require') as (id: string) => unknown;
    const mod = req('ajv') as unknown;

    // ajv v7+ uses default export shape; v6 has the constructor on the
    // module itself. Handle both.
    const Ctor =
      (mod as { default?: new () => AjvLike }).default ??
      (mod as new () => AjvLike);

    if (typeof Ctor !== 'function') return null;
    const inst = new Ctor() as AjvLike;
    if (typeof inst.compile !== 'function') return null;
    return inst;
  } catch {
    return null;
  }
}

function validateWithAjv(
  ajv: AjvLike,
  schema: Schema,
  payload: unknown,
): ValidationResult {
  let validate: AjvValidateFn;
  try {
    validate = ajv.compile(schema) as AjvValidateFn;
  } catch (err: unknown) {
    return {
      ok: false,
      errors: [
        {
          path: '',
          message: `invalid schema: ${(err as Error).message ?? String(err)}`,
        },
      ],
    };
  }

  const ok = validate(payload);
  if (ok) return { ok: true };

  const rawErrors = validate.errors ?? [];
  const errors: ValidationError[] = rawErrors.map((e) => ({
    path: ajvPath(e),
    message: e.message ?? 'validation failed',
  }));
  return { ok: false, errors };
}

function ajvPath(e: AjvErrorLike): string {
  // ajv v7+ emits instancePath like '/foo/bar' or ''. v6 used dataPath
  // like '.foo.bar' or ''.
  const raw = e.instancePath ?? e.dataPath ?? '';
  if (!raw) return '';
  // Normalize to dotted form, trimming leading '/' or '.'.
  if (raw.startsWith('/')) {
    return raw.slice(1).split('/').join('.');
  }
  if (raw.startsWith('.')) {
    return raw.slice(1);
  }
  return raw;
}

// ─── hand-rolled fallback ────────────────────────────────────────────────

interface SchemaShape {
  type?: string | string[];
  properties?: Record<string, unknown>;
  required?: string[];
  enum?: unknown[];
  pattern?: string;
  items?: unknown;
  additionalProperties?: boolean | unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

function asShape(schema: Schema): SchemaShape | null {
  if (typeof schema !== 'object' || schema === null) return null;
  return schema as SchemaShape;
}

function joinPath(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`;
  if (parent === '') return key;
  return `${parent}.${key}`;
}

function validateNode(
  schema: Schema,
  payload: unknown,
  path: string,
  errors: ValidationError[],
): void {
  const s = asShape(schema);
  if (!s) {
    // Non-object schemas are treated as "anything goes".
    return;
  }

  if (s.enum) {
    const ok = s.enum.some((v) => deepEqual(v, payload));
    if (!ok) {
      errors.push({
        path,
        message: `value not in enum [${s.enum.map((v) => JSON.stringify(v)).join(', ')}]`,
      });
      return;
    }
  }

  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => matchesType(t, payload))) {
      errors.push({
        path,
        message: `expected type ${types.join('|')}, got ${describe(payload)}`,
      });
      return;
    }
  }

  // Type-specific keywords.
  if (typeof payload === 'string') {
    if (s.pattern !== undefined) {
      let re: RegExp;
      try {
        re = new RegExp(s.pattern);
      } catch {
        errors.push({ path, message: `invalid pattern: ${s.pattern}` });
        return;
      }
      if (!re.test(payload)) {
        errors.push({
          path,
          message: `does not match pattern ${s.pattern}`,
        });
      }
    }
    if (s.minLength !== undefined && payload.length < s.minLength) {
      errors.push({
        path,
        message: `length ${payload.length} < minLength ${s.minLength}`,
      });
    }
    if (s.maxLength !== undefined && payload.length > s.maxLength) {
      errors.push({
        path,
        message: `length ${payload.length} > maxLength ${s.maxLength}`,
      });
    }
  }

  if (typeof payload === 'number') {
    if (s.minimum !== undefined && payload < s.minimum) {
      errors.push({
        path,
        message: `value ${payload} < minimum ${s.minimum}`,
      });
    }
    if (s.maximum !== undefined && payload > s.maximum) {
      errors.push({
        path,
        message: `value ${payload} > maximum ${s.maximum}`,
      });
    }
  }

  if (Array.isArray(payload)) {
    if (s.items !== undefined) {
      for (let i = 0; i < payload.length; i++) {
        validateNode(s.items, payload[i], joinPath(path, i), errors);
      }
    }
  }

  if (
    payload !== null &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    const obj = payload as Record<string, unknown>;
    if (s.required) {
      for (const r of s.required) {
        if (!(r in obj)) {
          errors.push({
            path: joinPath(path, r),
            message: `required property '${r}' missing`,
          });
        }
      }
    }
    if (s.properties) {
      for (const [k, sub] of Object.entries(s.properties)) {
        if (k in obj) {
          validateNode(sub, obj[k], joinPath(path, k), errors);
        }
      }
    }
    if (s.additionalProperties === false && s.properties) {
      const allowed = new Set(Object.keys(s.properties));
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) {
          errors.push({
            path: joinPath(path, k),
            message: `additional property '${k}' not allowed`,
          });
        }
      }
    } else if (
      s.additionalProperties &&
      typeof s.additionalProperties === 'object' &&
      s.properties
    ) {
      const allowed = new Set(Object.keys(s.properties));
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) {
          validateNode(
            s.additionalProperties,
            obj[k],
            joinPath(path, k),
            errors,
          );
        }
      }
    }
  }
}

function matchesType(t: string, payload: unknown): boolean {
  switch (t) {
    case 'string':
      return typeof payload === 'string';
    case 'number':
      return typeof payload === 'number' && !Number.isNaN(payload);
    case 'integer':
      return (
        typeof payload === 'number' &&
        Number.isFinite(payload) &&
        Math.floor(payload) === payload
      );
    case 'boolean':
      return typeof payload === 'boolean';
    case 'null':
      return payload === null;
    case 'array':
      return Array.isArray(payload);
    case 'object':
      return (
        typeof payload === 'object' &&
        payload !== null &&
        !Array.isArray(payload)
      );
    default:
      return false;
  }
}

function describe(payload: unknown): string {
  if (payload === null) return 'null';
  if (Array.isArray(payload)) return 'array';
  return typeof payload;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keysA = Object.keys(ao);
  const keysB = Object.keys(bo);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEqual(ao[k], bo[k])) return false;
  }
  return true;
}

// ─── compat helpers ──────────────────────────────────────────────────────

function requiredFields(schema: Schema): Set<string> {
  const s = asShape(schema);
  if (!s || !Array.isArray(s.required)) return new Set();
  return new Set(s.required);
}
