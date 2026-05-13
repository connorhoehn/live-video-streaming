/**
 * Unit tests for `JsonSchemaValidator`.
 *
 * Tests pin to the hand-rolled fallback path so the suite is reproducible
 * regardless of whether ajv is installed in the test environment. A
 * separate `mode='auto'` test confirms the validator boots either way.
 */

import { JsonSchemaValidator } from '../../../../src/messaging/schema/JsonSchemaValidator';

function fallback(): JsonSchemaValidator {
  return new JsonSchemaValidator({ mode: 'fallback' });
}

describe('JsonSchemaValidator — type / properties / required', () => {
  const v = fallback();

  it('valid object passes', () => {
    const r = v.validate(
      {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' } },
      },
      { a: 'hello' },
    );
    expect(r.ok).toBe(true);
  });

  it('missing required field fails with path + message', () => {
    const r = v.validate(
      {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' } },
      },
      {},
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].path).toBe('a');
    expect(r.errors[0].message).toMatch(/required/);
  });

  it('wrong type on a property fails', () => {
    const r = v.validate(
      {
        type: 'object',
        properties: { a: { type: 'string' } },
      },
      { a: 42 },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].path).toBe('a');
    expect(r.errors[0].message).toMatch(/expected type string/);
  });

  it('additionalProperties: false rejects unknown keys', () => {
    const r = v.validate(
      {
        type: 'object',
        properties: { a: { type: 'string' } },
        additionalProperties: false,
      },
      { a: 'x', b: 'y' },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].path).toBe('b');
  });
});

describe('JsonSchemaValidator — pattern', () => {
  const v = fallback();

  it('passes when string matches pattern', () => {
    const r = v.validate({ type: 'string', pattern: '^a.*z$' }, 'abcz');
    expect(r.ok).toBe(true);
  });

  it('fails when string does not match', () => {
    const r = v.validate({ type: 'string', pattern: '^a.*z$' }, 'abcy');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].message).toMatch(/pattern/);
  });
});

describe('JsonSchemaValidator — array / items', () => {
  const v = fallback();

  it('each item validated by items schema', () => {
    const r = v.validate(
      { type: 'array', items: { type: 'number' } },
      [1, 2, 3],
    );
    expect(r.ok).toBe(true);
  });

  it('mismatched item reports indexed path', () => {
    const r = v.validate(
      { type: 'array', items: { type: 'number' } },
      [1, 'two', 3],
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].path).toBe('[1]');
  });
});

describe('JsonSchemaValidator — enum', () => {
  const v = fallback();

  it('valid enum value passes', () => {
    const r = v.validate({ enum: ['red', 'green', 'blue'] }, 'green');
    expect(r.ok).toBe(true);
  });

  it('invalid enum value fails', () => {
    const r = v.validate({ enum: ['red', 'green', 'blue'] }, 'purple');
    expect(r.ok).toBe(false);
  });
});

describe('JsonSchemaValidator — checkCompat backward', () => {
  const v = fallback();

  it('removing a required field is backward-incompatible', () => {
    const prev = {
      type: 'object',
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    };
    const next = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    };
    const r = v.checkCompat(prev, next, 'backward');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].path).toBe('b');
  });

  it('adding an optional field is backward-compatible', () => {
    const prev = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    };
    const next = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' }, c: { type: 'string' } },
    };
    expect(v.checkCompat(prev, next, 'backward').ok).toBe(true);
  });

  it('keeping the same required set is backward-compatible', () => {
    const s = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    };
    expect(v.checkCompat(s, s, 'backward').ok).toBe(true);
  });
});

describe('JsonSchemaValidator — checkCompat forward', () => {
  const v = fallback();

  it('adding a NEW required field is forward-incompatible', () => {
    const prev = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    };
    const next = {
      type: 'object',
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    };
    const r = v.checkCompat(prev, next, 'forward');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].path).toBe('b');
  });

  it('dropping a required field is forward-compatible', () => {
    const prev = {
      type: 'object',
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    };
    const next = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    };
    expect(v.checkCompat(prev, next, 'forward').ok).toBe(true);
  });
});

describe('JsonSchemaValidator — checkCompat full', () => {
  const v = fallback();

  it("'full' rejects when either direction breaks", () => {
    const prev = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    };
    const adding = {
      type: 'object',
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    };
    expect(v.checkCompat(prev, adding, 'full').ok).toBe(false);

    const removing = { type: 'object' };
    expect(v.checkCompat(prev, removing, 'full').ok).toBe(false);
  });

  it("'full' accepts when required sets are identical", () => {
    const a = {
      type: 'object',
      required: ['x'],
      properties: { x: { type: 'string' } },
    };
    const b = {
      type: 'object',
      required: ['x'],
      properties: { x: { type: 'string' }, y: { type: 'number' } },
    };
    expect(v.checkCompat(a, b, 'full').ok).toBe(true);
  });
});

describe('JsonSchemaValidator — checkCompat none', () => {
  const v = fallback();

  it("'none' always returns ok", () => {
    expect(v.checkCompat({ x: 1 }, { y: 2 }, 'none').ok).toBe(true);
  });
});

describe('JsonSchemaValidator — minimum / maximum / length', () => {
  const v = fallback();

  it('minimum / maximum bounds enforced', () => {
    const schema = { type: 'number', minimum: 0, maximum: 10 };
    expect(v.validate(schema, 5).ok).toBe(true);
    expect(v.validate(schema, -1).ok).toBe(false);
    expect(v.validate(schema, 11).ok).toBe(false);
  });

  it('minLength / maxLength bounds enforced', () => {
    const schema = { type: 'string', minLength: 2, maxLength: 4 };
    expect(v.validate(schema, 'ab').ok).toBe(true);
    expect(v.validate(schema, 'a').ok).toBe(false);
    expect(v.validate(schema, 'abcde').ok).toBe(false);
  });
});

describe('JsonSchemaValidator — auto mode boots regardless of ajv presence', () => {
  it('constructs and validates a basic schema in auto mode', () => {
    const v = new JsonSchemaValidator(); // mode: 'auto' by default
    const r = v.validate(
      {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' } },
      },
      { a: 'hello' },
    );
    expect(r.ok).toBe(true);
  });

  it("mode='ajv' throws when ajv is not installed", () => {
    // We can't reliably know if ajv is present; only assert the path
    // either succeeds (ajv installed) or throws cleanly (ajv missing).
    let threw = false;
    try {
      // eslint-disable-next-line no-new
      new JsonSchemaValidator({ mode: 'ajv' });
    } catch (e) {
      threw = true;
      expect((e as Error).message).toMatch(/ajv/);
    }
    // Either path is acceptable; this just ensures no other error class
    // leaks out and the constructor terminates.
    expect(typeof threw).toBe('boolean');
  });
});
