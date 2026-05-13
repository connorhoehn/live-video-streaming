/**
 * Unit tests for `InMemorySchemaRegistry`.
 */

import { InMemorySchemaRegistry } from '../../../../src/messaging/schema/InMemorySchemaRegistry';
import { JsonSchemaValidator } from '../../../../src/messaging/schema/JsonSchemaValidator';

function makeRegistry(now?: () => number): InMemorySchemaRegistry {
  return new InMemorySchemaRegistry({
    validator: new JsonSchemaValidator({ mode: 'fallback' }),
    now,
  });
}

describe('InMemorySchemaRegistry', () => {
  it('register stores the schema and get(handle) returns it', () => {
    const reg = makeRegistry(() => 1234);
    const handle = reg.register('User', { type: 'object' });
    expect(handle).toEqual({ name: 'User', version: 1 });

    const fetched = reg.get(handle);
    expect(fetched).not.toBeNull();
    expect(fetched!.schema).toEqual({ type: 'object' });
    expect(fetched!.registeredAtMs).toBe(1234);
  });

  it('auto-versioning assigns 1, 2, 3 on successive evolve calls', () => {
    const reg = makeRegistry();
    const h1 = reg.register('User', { type: 'object' });
    const h2 = reg.evolve('User', { type: 'object' }, { compatMode: 'none' });
    const h3 = reg.evolve('User', { type: 'object' }, { compatMode: 'none' });
    expect([h1.version, h2.version, h3.version]).toEqual([1, 2, 3]);
  });

  it('register with pinned version: 5 succeeds', () => {
    const reg = makeRegistry();
    const handle = reg.register('User', { type: 'object' }, { version: 5 });
    expect(handle.version).toBe(5);
    expect(reg.get(handle)!.handle.version).toBe(5);
  });

  it('register pinned to existing version throws', () => {
    const reg = makeRegistry();
    reg.register('User', { type: 'object' }, { version: 5 });
    expect(() =>
      reg.register('User', { type: 'object' }, { version: 5 }),
    ).toThrow(/already registered/);
  });

  it('after pinned register, auto-version continues from latest', () => {
    const reg = makeRegistry();
    reg.register('User', { type: 'object' }, { version: 5 });
    const next = reg.evolve(
      'User',
      { type: 'object' },
      { compatMode: 'none' },
    );
    expect(next.version).toBe(6);
  });

  it('versions(name) returns newest first', () => {
    const reg = makeRegistry();
    reg.register('User', { type: 'object' });
    reg.evolve('User', { type: 'object' }, { compatMode: 'none' });
    reg.evolve('User', { type: 'object' }, { compatMode: 'none' });
    const v = reg.versions('User');
    expect(v.map((r) => r.handle.version)).toEqual([3, 2, 1]);
  });

  it('versions(name) of unknown name returns empty array', () => {
    const reg = makeRegistry();
    expect(reg.versions('Unknown')).toEqual([]);
  });

  it('evolve with backward incompat (removed required) throws', () => {
    const reg = makeRegistry();
    reg.register('User', {
      type: 'object',
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    });
    expect(() =>
      reg.evolve(
        'User',
        {
          type: 'object',
          required: ['a'],
          properties: { a: { type: 'string' } },
        },
        { compatMode: 'backward' },
      ),
    ).toThrow(/incompatible/);
  });

  it("evolve with compatMode='none' accepts breaking change", () => {
    const reg = makeRegistry();
    reg.register('User', {
      type: 'object',
      required: ['a', 'b'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    });
    const next = reg.evolve(
      'User',
      { type: 'object' },
      { compatMode: 'none' },
    );
    expect(next.version).toBe(2);
  });

  it('evolve uses default mode=backward when omitted', () => {
    const reg = makeRegistry();
    reg.register('User', {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string' } },
    });
    expect(() => reg.evolve('User', { type: 'object' })).toThrow(
      /incompatible/,
    );
  });

  it('evolve on a fresh name behaves like register', () => {
    const reg = makeRegistry();
    const handle = reg.evolve('Brand', { type: 'object' });
    expect(handle.version).toBe(1);
    expect(reg.versions('Brand')).toHaveLength(1);
  });

  it('validate delegates to validator: passes returns ok:true', () => {
    const reg = makeRegistry();
    const handle = reg.register('User', {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } },
    });
    const result = reg.validate(handle, { name: 'alice' });
    expect(result.ok).toBe(true);
  });

  it('validate delegates to validator: failures return errors', () => {
    const reg = makeRegistry();
    const handle = reg.register('User', {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } },
    });
    const result = reg.validate(handle, {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('look up by handle for an unknown name returns null', () => {
    const reg = makeRegistry();
    expect(reg.get({ name: 'never', version: 1 })).toBeNull();
  });

  it('look up by handle for a known name with unknown version returns null', () => {
    const reg = makeRegistry();
    reg.register('User', { type: 'object' });
    expect(reg.get({ name: 'User', version: 99 })).toBeNull();
  });

  it('validate against an unknown handle returns ok:false', () => {
    const reg = makeRegistry();
    const r = reg.validate({ name: 'never', version: 1 }, {});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0].message).toMatch(/unknown schema/);
  });

  it('different names are isolated', () => {
    const reg = makeRegistry();
    const a = reg.register('A', { type: 'object' });
    const b = reg.register('B', { type: 'object' });
    expect(a.version).toBe(1);
    expect(b.version).toBe(1);
    expect(reg.versions('A')).toHaveLength(1);
    expect(reg.versions('B')).toHaveLength(1);
  });

  it('falls back to default validator when none supplied', () => {
    const reg = new InMemorySchemaRegistry();
    const handle = reg.register('User', {
      type: 'object',
      required: ['n'],
      properties: { n: { type: 'string' } },
    });
    expect(reg.validate(handle, { n: 'x' }).ok).toBe(true);
    expect(reg.validate(handle, {}).ok).toBe(false);
  });
});
