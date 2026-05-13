/**
 * Unit tests for EntityTypeRegistry — entity type registration and metadata
 * validation.
 */

import {
  EntityTypeRegistry,
  EntityTypeDefinition,
} from '../../../../src/cluster/entity/EntityTypeRegistry';

describe('EntityTypeRegistry', () => {
  let registry: EntityTypeRegistry;

  beforeEach(() => {
    registry = new EntityTypeRegistry();
  });

  // ── Registration ──────────────────────────────────────────────────────

  it('registers a type and getType returns it', () => {
    const def: EntityTypeDefinition = {
      prefix: 'user:',
      description: 'User entities',
      requiredFields: ['name'],
    };
    registry.register(def);

    const retrieved = registry.getType('user:');
    expect(retrieved).toBe(def);
  });

  it('throws when registering a duplicate prefix', () => {
    registry.register({ prefix: 'user:' });

    expect(() => registry.register({ prefix: 'user:' })).toThrow(
      'Entity type with prefix "user:" is already registered',
    );
  });

  it('unregister removes a previously registered type', () => {
    registry.register({ prefix: 'user:' });
    expect(registry.unregister('user:')).toBe(true);
    expect(registry.getType('user:')).toBeUndefined();
  });

  it('unregister returns false for an unregistered prefix', () => {
    expect(registry.unregister('nonexistent:')).toBe(false);
  });

  // ── Prefix matching ───────────────────────────────────────────────────

  it('getTypeForEntity matches entity ID by registered prefix', () => {
    const userDef: EntityTypeDefinition = { prefix: 'user:' };
    const sessionDef: EntityTypeDefinition = { prefix: 'session:' };
    registry.register(userDef);
    registry.register(sessionDef);

    expect(registry.getTypeForEntity('user:123')).toBe(userDef);
    expect(registry.getTypeForEntity('session:abc')).toBe(sessionDef);
    expect(registry.getTypeForEntity('unknown:xyz')).toBeUndefined();
  });

  it('getRegisteredPrefixes returns all registered prefixes', () => {
    registry.register({ prefix: 'user:' });
    registry.register({ prefix: 'session:' });
    registry.register({ prefix: 'task:' });

    const prefixes = registry.getRegisteredPrefixes();
    expect(prefixes.sort()).toEqual(['session:', 'task:', 'user:']);
  });

  // ── Validation — permissive default ───────────────────────────────────

  it('validate passes for an entity with no registered type (permissive default)', () => {
    const result = registry.validate('unknown:xyz', { anything: true });
    expect(result).toEqual({ valid: true });
  });

  // ── Validation — required fields ──────────────────────────────────────

  it('validate fails when a required field is missing', () => {
    registry.register({
      prefix: 'user:',
      requiredFields: ['name', 'email'],
    });

    const result = registry.validate('user:123', { name: 'Alice' });
    expect(result).toEqual({
      valid: false,
      error: 'Missing required field "email" for entity type "user:"',
    });
  });

  it('validate passes when all required fields are present', () => {
    registry.register({
      prefix: 'user:',
      requiredFields: ['name', 'email'],
    });

    const result = registry.validate('user:123', { name: 'Alice', email: 'a@b.com' });
    expect(result).toEqual({ valid: true });
  });

  it('validate treats undefined metadata as empty object for required-field checks', () => {
    registry.register({
      prefix: 'user:',
      requiredFields: ['name'],
    });

    const result = registry.validate('user:123', undefined);
    expect(result).toEqual({
      valid: false,
      error: 'Missing required field "name" for entity type "user:"',
    });
  });

  // ── Validation — custom validator ─────────────────────────────────────

  it('custom validator returning an error string causes validate to fail', () => {
    registry.register({
      prefix: 'order:',
      validator: (meta) => {
        if (typeof meta.amount !== 'number') return 'amount must be a number';
        if (meta.amount <= 0) return 'amount must be positive';
        return true;
      },
    });

    expect(registry.validate('order:1', { amount: -5 })).toEqual({
      valid: false,
      error: 'amount must be positive',
    });

    expect(registry.validate('order:2', { amount: 'nope' })).toEqual({
      valid: false,
      error: 'amount must be a number',
    });
  });

  it('custom validator returning true causes validate to pass', () => {
    registry.register({
      prefix: 'order:',
      validator: () => true,
    });

    const result = registry.validate('order:1', { anything: 'goes' });
    expect(result).toEqual({ valid: true });
  });

  // ── Validation — combined required fields + custom validator ──────────

  it('required-field check runs before custom validator', () => {
    const validatorCalls: Record<string, any>[] = [];
    registry.register({
      prefix: 'item:',
      requiredFields: ['sku'],
      validator: (meta) => {
        validatorCalls.push(meta);
        return true;
      },
    });

    // Missing required field — validator should NOT be called
    const fail = registry.validate('item:1', {});
    expect(fail.valid).toBe(false);
    expect(validatorCalls).toHaveLength(0);

    // All required fields present — validator IS called
    const pass = registry.validate('item:2', { sku: 'ABC' });
    expect(pass.valid).toBe(true);
    expect(validatorCalls).toHaveLength(1);
  });
});
