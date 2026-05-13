/**
 * Unit tests for `EntityTypeRegistry`.
 *
 * Covers:
 *   - register: success, duplicate-prefix error
 *   - unregister: removes existing prefix, returns false for unknown prefix
 *   - getTypeForEntity: matches by prefix, returns undefined for unregistered
 *   - getType: exact prefix lookup, returns undefined for unknown
 *   - getRegisteredPrefixes: empty registry, then after registrations
 *   - validate: unregistered entity → valid (permissive default)
 *              missing required field → invalid with error message
 *              all required fields present → valid
 *              custom validator returning string → invalid
 *              custom validator returning true → valid
 *              both required fields and validator → combined checks
 *              undefined metadata → treated as empty object
 */

import { EntityTypeRegistry } from '../../../../src/cluster/entity/EntityTypeRegistry';

describe('EntityTypeRegistry', () => {
  let reg: EntityTypeRegistry;

  beforeEach(() => {
    reg = new EntityTypeRegistry();
  });

  // ─── register ──────────────────────────────────────────────────────────────

  describe('register', () => {
    it('stores the definition and makes it retrievable', () => {
      reg.register({ prefix: 'user:', description: 'A user entity' });
      expect(reg.getType('user:')).toMatchObject({ prefix: 'user:', description: 'A user entity' });
    });

    it('throws when the same prefix is registered twice', () => {
      reg.register({ prefix: 'order:' });
      expect(() => reg.register({ prefix: 'order:' })).toThrow(
        'already registered',
      );
    });

    it('allows multiple distinct prefixes', () => {
      reg.register({ prefix: 'user:' });
      reg.register({ prefix: 'session:' });
      expect(reg.getRegisteredPrefixes()).toHaveLength(2);
    });
  });

  // ─── unregister ────────────────────────────────────────────────────────────

  describe('unregister', () => {
    it('removes a registered prefix and returns true', () => {
      reg.register({ prefix: 'job:' });
      expect(reg.unregister('job:')).toBe(true);
      expect(reg.getType('job:')).toBeUndefined();
    });

    it('returns false for an unknown prefix', () => {
      expect(reg.unregister('nope:')).toBe(false);
    });

    it('returns false when called a second time on the same prefix', () => {
      reg.register({ prefix: 'task:' });
      reg.unregister('task:');
      expect(reg.unregister('task:')).toBe(false);
    });
  });

  // ─── getTypeForEntity ──────────────────────────────────────────────────────

  describe('getTypeForEntity', () => {
    it('returns the definition whose prefix matches the entityId', () => {
      reg.register({ prefix: 'user:' });
      const def = reg.getTypeForEntity('user:42');
      expect(def?.prefix).toBe('user:');
    });

    it('returns undefined when no prefix matches', () => {
      reg.register({ prefix: 'user:' });
      expect(reg.getTypeForEntity('order:99')).toBeUndefined();
    });

    it('returns undefined for an empty registry', () => {
      expect(reg.getTypeForEntity('anything:1')).toBeUndefined();
    });
  });

  // ─── getType ───────────────────────────────────────────────────────────────

  describe('getType', () => {
    it('returns the definition for an exact prefix match', () => {
      reg.register({ prefix: 'device:' });
      expect(reg.getType('device:')).toMatchObject({ prefix: 'device:' });
    });

    it('returns undefined for an unregistered prefix', () => {
      expect(reg.getType('unknown:')).toBeUndefined();
    });
  });

  // ─── getRegisteredPrefixes ─────────────────────────────────────────────────

  describe('getRegisteredPrefixes', () => {
    it('returns an empty array for a fresh registry', () => {
      expect(reg.getRegisteredPrefixes()).toEqual([]);
    });

    it('lists all registered prefixes', () => {
      reg.register({ prefix: 'a:' });
      reg.register({ prefix: 'b:' });
      reg.register({ prefix: 'c:' });
      expect(reg.getRegisteredPrefixes()).toEqual(expect.arrayContaining(['a:', 'b:', 'c:']));
      expect(reg.getRegisteredPrefixes()).toHaveLength(3);
    });

    it('does not include unregistered prefixes', () => {
      reg.register({ prefix: 'x:' });
      reg.unregister('x:');
      expect(reg.getRegisteredPrefixes()).toEqual([]);
    });
  });

  // ─── validate ──────────────────────────────────────────────────────────────

  describe('validate', () => {
    it('returns valid for an entity whose prefix is not registered (permissive default)', () => {
      expect(reg.validate('unknown:99', { foo: 'bar' })).toEqual({ valid: true });
    });

    it('returns valid when no required fields are defined', () => {
      reg.register({ prefix: 'user:' });
      expect(reg.validate('user:1', {})).toEqual({ valid: true });
    });

    it('returns invalid when a required field is missing', () => {
      reg.register({ prefix: 'user:', requiredFields: ['email'] });
      const result = reg.validate('user:1', { name: 'Alice' });
      expect(result.valid).toBe(false);
      expect((result as { valid: false; error: string }).error).toMatch('email');
    });

    it('returns valid when all required fields are present', () => {
      reg.register({ prefix: 'user:', requiredFields: ['email', 'role'] });
      expect(reg.validate('user:1', { email: 'a@b.com', role: 'admin' })).toEqual({ valid: true });
    });

    it('returns invalid when the custom validator returns an error string', () => {
      reg.register({
        prefix: 'product:',
        validator: (meta) => (meta.price > 0 ? true : 'price must be positive'),
      });
      const result = reg.validate('product:5', { price: -1 });
      expect(result.valid).toBe(false);
      expect((result as { valid: false; error: string }).error).toBe('price must be positive');
    });

    it('returns valid when the custom validator returns true', () => {
      reg.register({
        prefix: 'product:',
        validator: (meta) => (meta.price > 0 ? true : 'price must be positive'),
      });
      expect(reg.validate('product:5', { price: 9.99 })).toEqual({ valid: true });
    });

    it('checks required fields before running the validator', () => {
      const validatorSpy = jest.fn().mockReturnValue(true);
      reg.register({
        prefix: 'item:',
        requiredFields: ['sku'],
        validator: validatorSpy,
      });
      const result = reg.validate('item:1', {});
      expect(result.valid).toBe(false);
      // Validator should not be called when required field check fails
      expect(validatorSpy).not.toHaveBeenCalled();
    });

    it('treats undefined metadata as an empty object (required field check)', () => {
      reg.register({ prefix: 'node:', requiredFields: ['zone'] });
      const result = reg.validate('node:1', undefined);
      expect(result.valid).toBe(false);
      expect((result as { valid: false; error: string }).error).toMatch('zone');
    });

    it('treats undefined metadata as an empty object (no required fields → valid)', () => {
      reg.register({ prefix: 'node:' });
      expect(reg.validate('node:1', undefined)).toEqual({ valid: true });
    });
  });
});
