/**
 * Contract suite for `SchemaRegistry` implementations (U12).
 *
 * Exports `runSchemaRegistryContractTests(name, factory)` so consumer
 * implementations can self-test. The library wires it for
 * `InMemorySchemaRegistry` below.
 *
 * The contract is implementation-agnostic: it does not assume a specific
 * validator. Tests use a JSON-Schema-shaped schema since the in-memory
 * registry's default validator is `JsonSchemaValidator`.
 */

import { InMemorySchemaRegistry } from '../../../../src/messaging/schema/InMemorySchemaRegistry';
import { JsonSchemaValidator } from '../../../../src/messaging/schema/JsonSchemaValidator';
import type {
  SchemaRegistry,
} from '../../../../src/messaging/schema/SchemaRegistry';

export function runSchemaRegistryContractTests(
  name: string,
  factory: () => SchemaRegistry,
): void {
  describe(`SchemaRegistry contract — ${name}`, () => {
    it('register / get round-trip', () => {
      const reg = factory();
      const schema = { type: 'object', properties: { a: { type: 'string' } } };
      const handle = reg.register('X', schema);

      const fetched = reg.get(handle);
      expect(fetched).not.toBeNull();
      expect(fetched!.handle).toEqual(handle);
      expect(fetched!.schema).toEqual(schema);
    });

    it('validate succeeds on conforming payload', () => {
      const reg = factory();
      const handle = reg.register('X', {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' } },
      });
      const result = reg.validate(handle, { a: 'hello' });
      expect(result.ok).toBe(true);
    });

    it('validate fails on non-conforming payload with path + message', () => {
      const reg = factory();
      const handle = reg.register('X', {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' } },
      });
      const result = reg.validate(handle, {});
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.length).toBeGreaterThan(0);
      for (const e of result.errors) {
        expect(typeof e.path).toBe('string');
        expect(typeof e.message).toBe('string');
        expect(e.message.length).toBeGreaterThan(0);
      }
    });

    it('versioning: auto-increments on evolve', () => {
      const reg = factory();
      const h1 = reg.register('X', { type: 'object' });
      const h2 = reg.evolve('X', { type: 'object' }, { compatMode: 'none' });
      const h3 = reg.evolve('X', { type: 'object' }, { compatMode: 'none' });
      expect(h1.version).toBe(1);
      expect(h2.version).toBe(2);
      expect(h3.version).toBe(3);
    });

    it('versions(name) returns newest first', () => {
      const reg = factory();
      reg.register('X', { type: 'object', _tag: 'v1' } as unknown);
      reg.evolve('X', { type: 'object', _tag: 'v2' } as unknown, {
        compatMode: 'none',
      });
      reg.evolve('X', { type: 'object', _tag: 'v3' } as unknown, {
        compatMode: 'none',
      });
      const list = reg.versions('X');
      expect(list.map((r) => r.handle.version)).toEqual([3, 2, 1]);
    });

    it('evolve respects compatMode (rejects incompatible)', () => {
      const reg = factory();
      reg.register('X', {
        type: 'object',
        required: ['a', 'b'],
        properties: { a: { type: 'string' }, b: { type: 'string' } },
      });
      // Removing 'b' from required is backward-incompatible.
      expect(() =>
        reg.evolve(
          'X',
          {
            type: 'object',
            required: ['a'],
            properties: { a: { type: 'string' } },
          },
          { compatMode: 'backward' },
        ),
      ).toThrow();
    });

    it('evolve with mode=none always accepts', () => {
      const reg = factory();
      reg.register('X', {
        type: 'object',
        required: ['a'],
        properties: { a: { type: 'string' } },
      });
      const next = reg.evolve(
        'X',
        { type: 'object' },
        { compatMode: 'none' },
      );
      expect(next.version).toBe(2);
    });

    it('get of unknown name returns null', () => {
      const reg = factory();
      expect(reg.get({ name: 'never', version: 1 })).toBeNull();
    });

    it('versions of unknown name returns empty', () => {
      const reg = factory();
      expect(reg.versions('never')).toEqual([]);
    });
  });
}

// Run the contract against the library's reference impl. Use the
// fallback validator path so the contract is reproducible regardless of
// whether ajv is installed in the test environment.
runSchemaRegistryContractTests(
  'InMemorySchemaRegistry',
  () =>
    new InMemorySchemaRegistry({
      validator: new JsonSchemaValidator({ mode: 'fallback' }),
    }),
);
