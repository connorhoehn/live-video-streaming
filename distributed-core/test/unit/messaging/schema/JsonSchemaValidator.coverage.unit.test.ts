/**
 * Coverage-gap tests for JsonSchemaValidator (fallback path)
 * (src/messaging/schema/JsonSchemaValidator.ts).
 * The existing unit test file covers the main type/properties/required/array
 * paths. This file covers lines not reached by those tests:
 *
 *   - joinPath with non-empty parent + string key (line 226): nested error paths
 *   - asShape returning null (line 237-238): true/primitive property schemas
 *   - invalid regex pattern (lines 270-271)
 *   - additionalProperties as schema object (lines 355-366)
 *   - matchesType: integer, boolean, null, default/unknown (lines 377-395)
 *   - deepEqual with arrays and nested objects (lines 410-427) via enum
 *   - describe() with null and array payloads (lines 399-403) via type mismatch
 */

import { JsonSchemaValidator } from '../../../../src/messaging/schema/JsonSchemaValidator';

// Always use fallback mode for reproducible tests (no AJV dependency).
function v(): JsonSchemaValidator {
  return new JsonSchemaValidator({ mode: 'fallback' });
}

// ---------------------------------------------------------------------------
// joinPath — nested error produces dotted path (line 226)
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — nested property path (joinPath line 226)', () => {
  it('reports dotted path for nested property error', () => {
    const result = v().validate(
      {
        type: 'object',
        properties: {
          address: {
            type: 'object',
            properties: {
              street: { type: 'string' },
            },
          },
        },
      },
      { address: { street: 42 } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.path).toBe('address.street');
  });
});

// ---------------------------------------------------------------------------
// asShape returning null — property schema is non-object (lines 237-238)
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — non-object property schema (asShape null)', () => {
  it('accepts any value when property schema is true (boolean, non-object)', () => {
    // `true` as a JSON Schema means "any value is valid"
    const result = v().validate(
      {
        type: 'object',
        properties: { x: true as any },
      },
      { x: 99999 },
    );
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Invalid regex pattern (lines 270-271)
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — invalid regex pattern', () => {
  it('reports an error when pattern is an invalid regex', () => {
    const result = v().validate(
      { type: 'string', pattern: '[unclosed' },
      'hello',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toContain('invalid pattern');
  });
});

// ---------------------------------------------------------------------------
// additionalProperties as schema object (lines 355-366)
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — additionalProperties as schema object', () => {
  it('validates extra properties against the additionalProperties schema', () => {
    const schema = {
      type: 'object',
      properties: { known: { type: 'string' } },
      additionalProperties: { type: 'number' },
    };

    // Extra property with valid type (number) → should pass
    expect(v().validate(schema, { known: 'x', extra: 42 }).ok).toBe(true);

    // Extra property with wrong type (string instead of number) → should fail
    const result = v().validate(schema, { known: 'x', extra: 'not-a-number' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.path).toBe('extra');
  });
});

// ---------------------------------------------------------------------------
// matchesType — integer, boolean, null, unknown type (lines 377-395)
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — matchesType coverage', () => {
  it('integer type: accepts a whole number', () => {
    expect(v().validate({ type: 'integer' }, 7).ok).toBe(true);
  });

  it('integer type: rejects a float', () => {
    const r = v().validate({ type: 'integer' }, 1.5);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.message).toContain('integer');
  });

  it('boolean type: accepts true/false', () => {
    expect(v().validate({ type: 'boolean' }, true).ok).toBe(true);
    expect(v().validate({ type: 'boolean' }, false).ok).toBe(true);
  });

  it('boolean type: rejects non-boolean', () => {
    expect(v().validate({ type: 'boolean' }, 1).ok).toBe(false);
  });

  it('null type: accepts null', () => {
    expect(v().validate({ type: 'null' }, null).ok).toBe(true);
  });

  it('null type: rejects non-null', () => {
    const r = v().validate({ type: 'null' }, 0);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.message).toContain('null');
  });
});

// ---------------------------------------------------------------------------
// describe() — null and array payloads in type-mismatch messages (lines 400-401)
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — describe() in error messages', () => {
  it('describes null payload as "null" in type mismatch', () => {
    const r = v().validate({ type: 'string' }, null);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.message).toContain('null');
  });

  it('describes array payload as "array" in type mismatch', () => {
    const r = v().validate({ type: 'string' }, [1, 2, 3]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.message).toContain('array');
  });
});

// ---------------------------------------------------------------------------
// deepEqual — arrays and objects (lines 410-427) via enum
// ---------------------------------------------------------------------------

describe('JsonSchemaValidator — deepEqual with arrays and objects (enum)', () => {
  it('matches enum value that is an array', () => {
    expect(v().validate({ enum: [[1, 2], [3, 4]] }, [1, 2]).ok).toBe(true);
  });

  it('rejects mismatched array length in enum', () => {
    expect(v().validate({ enum: [[1, 2]] }, [1, 2, 3]).ok).toBe(false);
  });

  it('rejects array vs non-array in enum', () => {
    expect(v().validate({ enum: [[1, 2]] }, { 0: 1, 1: 2 }).ok).toBe(false);
  });

  it('matches enum value that is an object', () => {
    expect(v().validate({ enum: [{ a: 1 }, { b: 2 }] }, { a: 1 }).ok).toBe(true);
  });

  it('rejects enum object with different keys', () => {
    expect(v().validate({ enum: [{ a: 1 }] }, { a: 1, extra: 2 }).ok).toBe(false);
  });

  it('rejects enum object with different values', () => {
    expect(v().validate({ enum: [{ a: 1 }] }, { a: 99 }).ok).toBe(false);
  });

  it('handles nested array deepEqual (recursive)', () => {
    expect(v().validate({ enum: [[[1, 2], [3, 4]]] }, [[1, 2], [3, 4]]).ok).toBe(true);
  });
});
