/**
 * TTL-aware EntityRegistry tests (FR-1 — identity-server response doc).
 *
 * Covers:
 *  - proposeEntity with ttlMs sets expiresAt on the record
 *  - getEntity returns null after TTL expires (lazy expiry)
 *  - getAllKnownEntities / getLocalEntities / getEntitiesByNode exclude expired
 *  - updateEntity with ttlMs refreshes expiry
 *  - updateEntity without ttlMs preserves existing TTL
 *  - proposeEntity without ttlMs has no expiresAt
 *  - CRDT compact() evicts expired entries
 *  - InMemory + CRDT parity
 *
 * All tests use `jest.useFakeTimers()` for deterministic time control.
 */

import { CrdtEntityRegistry } from '../../../../src/cluster/entity/CrdtEntityRegistry';
import { InMemoryEntityRegistry } from '../../../../src/cluster/entity/InMemoryEntityRegistry';
import { EntityRegistry } from '../../../../src/cluster/entity/types';

jest.setTimeout(10_000);

// Helpers
function createInMemory(nodeId = 'node-A'): InMemoryEntityRegistry {
  return new InMemoryEntityRegistry(nodeId, { enableTestMode: true });
}

function createCrdt(nodeId = 'node-A'): CrdtEntityRegistry {
  return new CrdtEntityRegistry(nodeId, {
    tombstoneTTLMs: 60_000,
    compactionIntervalMs: 1_000,
  });
}

type RegistryFactory = () => EntityRegistry;

const registryFactories: [string, RegistryFactory][] = [
  ['InMemoryEntityRegistry', () => createInMemory()],
  ['CrdtEntityRegistry', () => createCrdt()],
];

describe('EntityRegistry — TTL / entity expiry (FR-1)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe.each(registryFactories)('%s', (_name, factory) => {
    let registry: EntityRegistry;

    beforeEach(async () => {
      registry = factory();
      await registry.start();
    });

    afterEach(async () => {
      await registry.stop();
    });

    it('proposeEntity with ttlMs sets expiresAt on the record', async () => {
      const now = Date.now();
      const record = await registry.proposeEntity('ttl-entity', { foo: 1 }, { ttlMs: 5_000 });

      expect(record.expiresAt).toBeDefined();
      expect(record.expiresAt).toBe(now + 5_000);
      expect(record.entityId).toBe('ttl-entity');
    });

    it('proposeEntity without ttlMs does not set expiresAt', async () => {
      const record = await registry.proposeEntity('no-ttl-entity', { foo: 1 });

      expect(record.expiresAt).toBeUndefined();
    });

    it('getEntity returns the record before TTL expires', async () => {
      await registry.proposeEntity('alive-entity', {}, { ttlMs: 10_000 });

      // Advance to just before expiry
      jest.advanceTimersByTime(9_999);

      const entity = registry.getEntity('alive-entity');
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe('alive-entity');
    });

    it('getEntity returns null after TTL expires (lazy expiry)', async () => {
      await registry.proposeEntity('expiring-entity', {}, { ttlMs: 5_000 });

      // Advance past expiry
      jest.advanceTimersByTime(5_000);

      expect(registry.getEntity('expiring-entity')).toBeNull();
    });

    it('getEntityHost returns null after TTL expires', async () => {
      await registry.proposeEntity('host-ttl', {}, { ttlMs: 3_000 });

      jest.advanceTimersByTime(3_000);

      expect(registry.getEntityHost('host-ttl')).toBeNull();
    });

    it('getAllKnownEntities excludes expired entries', async () => {
      await registry.proposeEntity('persistent', { type: 'forever' });
      await registry.proposeEntity('ephemeral', { type: 'temp' }, { ttlMs: 2_000 });

      // Before expiry — both present
      expect(registry.getAllKnownEntities().map(e => e.entityId)).toEqual(
        expect.arrayContaining(['persistent', 'ephemeral']),
      );

      // After expiry — only persistent remains
      jest.advanceTimersByTime(2_000);

      const entities = registry.getAllKnownEntities();
      expect(entities.map(e => e.entityId)).toContain('persistent');
      expect(entities.map(e => e.entityId)).not.toContain('ephemeral');
    });

    it('getLocalEntities excludes expired entries', async () => {
      await registry.proposeEntity('local-persist', {});
      await registry.proposeEntity('local-temp', {}, { ttlMs: 1_000 });

      jest.advanceTimersByTime(1_000);

      const locals = registry.getLocalEntities();
      expect(locals.map(e => e.entityId)).toContain('local-persist');
      expect(locals.map(e => e.entityId)).not.toContain('local-temp');
    });

    it('getEntitiesByNode excludes expired entries', async () => {
      await registry.proposeEntity('node-persist', {});
      await registry.proposeEntity('node-temp', {}, { ttlMs: 1_000 });

      jest.advanceTimersByTime(1_000);

      const byNode = registry.getEntitiesByNode('node-A');
      expect(byNode.map(e => e.entityId)).toContain('node-persist');
      expect(byNode.map(e => e.entityId)).not.toContain('node-temp');
    });

    it('updateEntity with ttlMs refreshes the expiry', async () => {
      const created = await registry.proposeEntity('refresh-entity', { v: 1 }, { ttlMs: 5_000 });
      const originalExpiry = created.expiresAt!;

      // Advance 3s, then update with new TTL
      jest.advanceTimersByTime(3_000);

      const updated = await registry.updateEntity('refresh-entity', { v: 2 }, { ttlMs: 10_000 });

      expect(updated.expiresAt).toBeDefined();
      expect(updated.expiresAt).toBe(Date.now() + 10_000);
      expect(updated.expiresAt).not.toBe(originalExpiry);

      // Original TTL would have expired at +5s, but entity is still alive at +6s
      jest.advanceTimersByTime(3_000); // now at +6s from start

      expect(registry.getEntity('refresh-entity')).not.toBeNull();
    });

    it('updateEntity without ttlMs on entity with existing TTL preserves the TTL', async () => {
      const created = await registry.proposeEntity('keep-ttl', { v: 1 }, { ttlMs: 10_000 });
      const originalExpiry = created.expiresAt!;

      jest.advanceTimersByTime(2_000);

      const updated = await registry.updateEntity('keep-ttl', { v: 2 });

      // expiresAt should be preserved from the original record
      expect(updated.expiresAt).toBe(originalExpiry);
    });

    it('entity without TTL never expires', async () => {
      await registry.proposeEntity('immortal', { v: 1 });

      // Advance a very long time
      jest.advanceTimersByTime(365 * 24 * 60 * 60 * 1000); // 1 year

      expect(registry.getEntity('immortal')).not.toBeNull();
    });
  });

  describe('CrdtEntityRegistry-specific TTL behavior', () => {
    let registry: CrdtEntityRegistry;

    beforeEach(async () => {
      registry = new CrdtEntityRegistry('node-A', {
        tombstoneTTLMs: 60_000,
        compactionIntervalMs: 1_000,
      });
      await registry.start();
    });

    afterEach(async () => {
      await registry.stop();
    });

    it('compact() evicts entries whose expiresAt has passed', async () => {
      // Use a long compaction interval so the timer does not auto-compact;
      // we drive compact() manually for deterministic assertions.
      await registry.stop();
      registry = new CrdtEntityRegistry('node-A', {
        tombstoneTTLMs: 60_000,
        compactionIntervalMs: 600_000, // effectively disabled for this test
      });
      await registry.start();

      await registry.proposeEntity('compact-persist', { type: 'forever' });
      await registry.proposeEntity('compact-temp', { type: 'temp' }, { ttlMs: 3_000 });

      // Both present before expiry
      expect(registry.getAllKnownEntities()).toHaveLength(2);

      // Advance past TTL and compact manually
      jest.advanceTimersByTime(3_000);
      const result = registry.compact();

      expect(result.expiredEntitiesEvicted).toBe(1);
      // After compaction, only the persistent entity remains in the entries map
      expect(registry.getAllKnownEntities()).toHaveLength(1);
      expect(registry.getEntity('compact-persist')).not.toBeNull();
      expect(registry.getEntity('compact-temp')).toBeNull();
    });

    it('compact() does not evict entities with TTL that have not yet expired', async () => {
      await registry.proposeEntity('not-yet', {}, { ttlMs: 60_000 });

      jest.advanceTimersByTime(30_000);
      const result = registry.compact();

      expect(result.expiredEntitiesEvicted).toBe(0);
      expect(registry.getEntity('not-yet')).not.toBeNull();
    });

    it('expiresAt propagates through applyRemoteUpdate', async () => {
      const expiresAt = Date.now() + 10_000;

      await registry.applyRemoteUpdate({
        entityId: 'remote-ttl',
        ownerNodeId: 'node-B',
        version: 100,
        timestamp: Date.now(),
        operation: 'CREATE',
        metadata: { source: 'remote' },
        expiresAt,
      });

      const entity = registry.getEntity('remote-ttl');
      expect(entity).not.toBeNull();
      expect(entity!.expiresAt).toBe(expiresAt);

      // After expiry, lazy read returns null
      jest.advanceTimersByTime(10_000);
      expect(registry.getEntity('remote-ttl')).toBeNull();
    });

    it('proposeEntity stamps expiresAt on the EntityUpdate in updateLog', async () => {
      await registry.proposeEntity('log-check', {}, { ttlMs: 5_000 });

      const updates = registry.getUpdatesAfter(0);
      const createUpdate = updates.find(u => u.entityId === 'log-check' && u.operation === 'CREATE');
      expect(createUpdate).toBeDefined();
      expect(createUpdate!.expiresAt).toBe(Date.now() + 5_000);
    });
  });
});
