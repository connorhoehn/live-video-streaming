/**
 * Unit tests for EntityRegistry.getEntitiesByPrefix()
 *
 * Covers InMemoryEntityRegistry and CrdtEntityRegistry (via factory helpers).
 * WriteAheadLogEntityRegistry is not tested here because its start() requires
 * file-system I/O; the implementation is structurally identical to InMemory.
 */

import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { EntityRegistry } from '../../../../src/cluster/entity/types';
import { InMemoryEntityRegistry } from '../../../../src/cluster/entity/InMemoryEntityRegistry';
import { CrdtEntityRegistry } from '../../../../src/cluster/entity/CrdtEntityRegistry';

jest.setTimeout(10_000);

// Helper: seed a registry with a standard set of prefixed entities.
async function seedEntities(registry: EntityRegistry): Promise<void> {
  await registry.proposeEntity('user:pool-1:alice', { role: 'admin' });
  await registry.proposeEntity('user:pool-1:bob', { role: 'viewer' });
  await registry.proposeEntity('user:pool-2:charlie', { role: 'editor' });
  await registry.proposeEntity('client:web-1', { type: 'browser' });
  await registry.proposeEntity('client:mobile-1', { type: 'app' });
  await registry.proposeEntity('session:abc123', { active: true });
}

describe.each([
  ['InMemoryEntityRegistry', () => EntityRegistryFactory.createMemory('node-prefix-test', { enableTestMode: true })],
  ['CrdtEntityRegistry', () => EntityRegistryFactory.createCRDT('node-prefix-test')],
] as const)('getEntitiesByPrefix — %s', (_name, createRegistry) => {
  let registry: EntityRegistry;

  beforeEach(async () => {
    registry = createRegistry();
    await registry.start();
  });

  afterEach(async () => {
    await registry.stop();
  });

  it('returns entities matching the prefix', async () => {
    await seedEntities(registry);

    const users = registry.getEntitiesByPrefix('user:pool-1:');
    expect(users).toHaveLength(2);

    const ids = users.map((e) => e.entityId).sort();
    expect(ids).toEqual(['user:pool-1:alice', 'user:pool-1:bob']);
  });

  it('returns empty array when no entities match', async () => {
    await seedEntities(registry);

    const result = registry.getEntitiesByPrefix('nonexistent:');
    expect(result).toEqual([]);
  });

  it('returns all entities when prefix is empty string', async () => {
    await seedEntities(registry);

    const all = registry.getEntitiesByPrefix('');
    expect(all).toHaveLength(6);
  });

  it('does not return deleted entities', async () => {
    await seedEntities(registry);

    // Delete one of the user:pool-1: entities
    await registry.releaseEntity('user:pool-1:alice');

    const users = registry.getEntitiesByPrefix('user:pool-1:');
    expect(users).toHaveLength(1);
    expect(users[0].entityId).toBe('user:pool-1:bob');
  });

  it('handles broader and narrower prefixes correctly', async () => {
    await seedEntities(registry);

    // Broader: all users
    const allUsers = registry.getEntitiesByPrefix('user:');
    expect(allUsers).toHaveLength(3);

    // Narrower: specific pool
    const pool2 = registry.getEntitiesByPrefix('user:pool-2:');
    expect(pool2).toHaveLength(1);
    expect(pool2[0].entityId).toBe('user:pool-2:charlie');

    // Exact match (full entityId as prefix)
    const exact = registry.getEntitiesByPrefix('session:abc123');
    expect(exact).toHaveLength(1);
    expect(exact[0].entityId).toBe('session:abc123');
  });

  it('returns empty array from an empty registry', () => {
    const result = registry.getEntitiesByPrefix('anything:');
    expect(result).toEqual([]);
  });
});
