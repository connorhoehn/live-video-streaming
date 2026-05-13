/**
 * Zone-aware tombstone TTL tests for CrdtEntityRegistry (P4b).
 *
 * Constant-TTL behavior is covered by the existing CrdtEntityRegistryTombstoneTTL
 * suite. This file verifies the function-form TTL: cross-zone tombstones are
 * retained longer than intra-zone, and the function form falls back to a
 * 60s constant when no ZoneTopology is wired.
 */

import { CrdtEntityRegistry } from '../../../../src/cluster/entity/CrdtEntityRegistry';
import type { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeUpdate(
  entityId: string,
  ownerNodeId: string,
  operation: 'CREATE' | 'DELETE',
  version: number,
  timestamp: number,
) {
  return {
    entityId,
    ownerNodeId,
    operation,
    version,
    timestamp,
    metadata: {},
  };
}

/**
 * Minimal ZoneTopology stub (structural duck-type — only the methods
 * CrdtEntityRegistry's effective-TTL helper consults).
 */
function makeFakeTopology(localZone: string, zoneOf: Record<string, string>) {
  return {
    getLocalZone: () => localZone,
    getZoneFor: (id: string) => zoneOf[id] ?? null,
  } as unknown as ZoneTopology;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CrdtEntityRegistry — zone-aware tombstone TTL', () => {
  describe('function form with ZoneTopology', () => {
    it('uses intra-zone TTL for tombstones from same zone', async () => {
      const topology = makeFakeTopology('az-a', { 'remote-a': 'az-a' });
      const registry = new CrdtEntityRegistry('local', {
        tombstoneTTLMs: ({ remoteZone, localZone }) =>
          remoteZone === localZone ? 1_000 : 60_000,
        zoneTopology: topology,
      });
      await registry.start();

      // Insert + delete an entity authored by remote-a (same zone).
      registry.applyRemoteUpdate(makeUpdate('e1', 'remote-a', 'CREATE', 1, Date.now()));
      registry.applyRemoteUpdate(makeUpdate('e1', 'remote-a', 'DELETE', 2, Date.now()));

      // Compact 2s later → intra-zone TTL=1s, tombstone evicted.
      const result = registry.compact(Date.now() + 2_000);
      expect(result.tombstonesEvicted).toBe(1);

      await registry.stop();
    });

    it('uses cross-zone TTL for tombstones from a different zone', async () => {
      const topology = makeFakeTopology('az-a', { 'remote-b': 'az-b' });
      const registry = new CrdtEntityRegistry('local', {
        tombstoneTTLMs: ({ remoteZone, localZone }) =>
          remoteZone === localZone ? 1_000 : 60_000,
        zoneTopology: topology,
      });
      await registry.start();

      registry.applyRemoteUpdate(makeUpdate('e1', 'remote-b', 'CREATE', 1, Date.now()));
      registry.applyRemoteUpdate(makeUpdate('e1', 'remote-b', 'DELETE', 2, Date.now()));

      // Compact 2s later → cross-zone TTL=60s, tombstone retained.
      const after2s = registry.compact(Date.now() + 2_000);
      expect(after2s.tombstonesEvicted).toBe(0);

      // Compact 65s later → cross-zone TTL=60s, tombstone evicted.
      const after65s = registry.compact(Date.now() + 65_000);
      expect(after65s.tombstonesEvicted).toBe(1);

      await registry.stop();
    });

    it('treats author with unknown zone as local (degrade gracefully)', async () => {
      const topology = makeFakeTopology('az-a', {});
      const registry = new CrdtEntityRegistry('local', {
        tombstoneTTLMs: ({ remoteZone, localZone }) =>
          remoteZone === localZone ? 1_000 : 60_000,
        zoneTopology: topology,
      });
      await registry.start();

      // Author 'unknown-node' has no zone mapping → falls back to local zone.
      registry.applyRemoteUpdate(makeUpdate('e1', 'unknown-node', 'CREATE', 1, Date.now()));
      registry.applyRemoteUpdate(makeUpdate('e1', 'unknown-node', 'DELETE', 2, Date.now()));

      const after2s = registry.compact(Date.now() + 2_000);
      expect(after2s.tombstonesEvicted).toBe(1);

      await registry.stop();
    });

    it('honors Infinity returned from the function (never evicts)', async () => {
      const topology = makeFakeTopology('az-a', { 'remote-b': 'az-b' });
      const registry = new CrdtEntityRegistry('local', {
        tombstoneTTLMs: () => Number.POSITIVE_INFINITY,
        zoneTopology: topology,
      });
      await registry.start();

      registry.applyRemoteUpdate(makeUpdate('e1', 'remote-b', 'CREATE', 1, Date.now()));
      registry.applyRemoteUpdate(makeUpdate('e1', 'remote-b', 'DELETE', 2, Date.now()));

      const result = registry.compact(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000);
      expect(result.tombstonesEvicted).toBe(0);

      await registry.stop();
    });
  });

  describe('function form WITHOUT ZoneTopology (fallback)', () => {
    it('falls back to a 60_000ms constant TTL', async () => {
      const fn = jest.fn(() => 1_000); // would say "evict at 1s"
      const registry = new CrdtEntityRegistry('local', {
        tombstoneTTLMs: fn,
        // no zoneTopology
      });
      await registry.start();

      registry.applyRemoteUpdate(makeUpdate('e1', 'author', 'CREATE', 1, Date.now()));
      registry.applyRemoteUpdate(makeUpdate('e1', 'author', 'DELETE', 2, Date.now()));

      // Without topology, the function is NOT consulted; TTL falls back to 60s.
      // At 30s, tombstone should still be present.
      const after30s = registry.compact(Date.now() + 30_000);
      expect(after30s.tombstonesEvicted).toBe(0);
      expect(fn).not.toHaveBeenCalled();

      // After 65s, evicted.
      const after65s = registry.compact(Date.now() + 65_000);
      expect(after65s.tombstonesEvicted).toBe(1);

      await registry.stop();
    });
  });

  describe('constant form (backwards compat)', () => {
    it('still works with a number TTL — no zone inspection', async () => {
      const registry = new CrdtEntityRegistry('local', {
        tombstoneTTLMs: 5_000,
      });
      await registry.start();

      registry.applyRemoteUpdate(makeUpdate('e1', 'author', 'CREATE', 1, Date.now()));
      registry.applyRemoteUpdate(makeUpdate('e1', 'author', 'DELETE', 2, Date.now()));

      expect(registry.compact(Date.now() + 3_000).tombstonesEvicted).toBe(0);
      expect(registry.compact(Date.now() + 6_000).tombstonesEvicted).toBe(1);

      await registry.stop();
    });
  });
});
