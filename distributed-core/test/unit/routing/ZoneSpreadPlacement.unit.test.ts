/**
 * Unit tests for ZoneSpreadPlacement (P3a).
 *
 * Verifies replica spread across distinct zones, degraded fallback when
 * fewer healthy zones than requested replicas, and stability under churn.
 */

import { ConsistentHashRing } from '../../../src/routing/ConsistentHashRing';
import { ZoneSpreadPlacement } from '../../../src/routing/ZoneSpreadPlacement';
import type { ZoneTopology } from '../../../src/cluster/topology/ZoneTopology';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a ConsistentHashRing pre-populated with `nodeIds` (all ALIVE).
 * Uses the standard 100 vnode multiplier so test ring stats match prod.
 */
function buildRing(nodeIds: string[]): ConsistentHashRing {
  const ring = new ConsistentHashRing(100);
  for (const id of nodeIds) ring.addNode(id);
  return ring;
}

/**
 * Build a structural ZoneTopology stub. Only the methods consumed by
 * ZoneSpreadPlacement are implemented (`getZoneFor`, `getLocalZone`).
 */
function buildTopology(zoneOf: Record<string, string>, localZone = 'az-a'): ZoneTopology {
  return {
    getLocalZone: () => localZone,
    getZoneFor: (id: string) => zoneOf[id] ?? null,
  } as unknown as ZoneTopology;
}

const ZONES_3x3: Record<string, string> = {
  'a1': 'az-a', 'a2': 'az-a', 'a3': 'az-a',
  'b1': 'az-b', 'b2': 'az-b', 'b3': 'az-b',
  'c1': 'az-c', 'c2': 'az-c', 'c3': 'az-c',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ZoneSpreadPlacement', () => {
  describe('with 3 healthy zones (3+3+3)', () => {
    const ring = buildRing(Object.keys(ZONES_3x3));
    const topology = buildTopology(ZONES_3x3);
    const placement = new ZoneSpreadPlacement(ring, topology);

    it('returns 3 nodes from 3 distinct zones for replicationFactor=3', () => {
      const decision = placement.resolve('foo', 3);
      expect(decision.nodes).toHaveLength(3);
      expect(new Set(decision.zones).size).toBe(3);
      expect(decision.degraded).toBe(false);
    });

    it('returns 2 nodes from 2 distinct zones for replicationFactor=2', () => {
      const decision = placement.resolve('foo', 2);
      expect(decision.nodes).toHaveLength(2);
      expect(new Set(decision.zones).size).toBe(2);
      expect(decision.degraded).toBe(false);
    });

    it('returns 1 node for replicationFactor=1 (single zone covered)', () => {
      const decision = placement.resolve('foo', 1);
      expect(decision.nodes).toHaveLength(1);
      expect(decision.degraded).toBe(false);
    });

    it('over-replication: replicationFactor=5 fills with overflow from covered zones', () => {
      const decision = placement.resolve('foo', 5);
      expect(decision.nodes).toHaveLength(5);
      // First 3 should be in 3 distinct zones; remaining 2 fill from already-covered.
      expect(new Set(decision.zones.slice(0, 3)).size).toBe(3);
      // Total distinct zones is still 3 (we have only 3).
      expect(new Set(decision.zones).size).toBe(3);
      // Degraded because we couldn't get 5 distinct zones (only 3 exist).
      expect(decision.degraded).toBe(true);
    });

    it('determinism: same key produces the same placement across calls', () => {
      const a = placement.resolve('stable-key', 3);
      const b = placement.resolve('stable-key', 3);
      expect(a.nodes).toEqual(b.nodes);
      expect(a.zones).toEqual(b.zones);
    });

    it('different keys often produce different placements (sanity)', () => {
      const placements = new Set<string>();
      for (let i = 0; i < 100; i++) {
        placements.add(placement.resolve(`key-${i}`, 3).nodes.join(','));
      }
      // Not strictly required, but if we only ever got one placement, we
      // wouldn't actually be hashing. Expect a reasonable spread.
      expect(placements.size).toBeGreaterThan(10);
    });
  });

  describe('with 2 healthy zones (3+3+0)', () => {
    const zones2x3 = {
      'a1': 'az-a', 'a2': 'az-a', 'a3': 'az-a',
      'b1': 'az-b', 'b2': 'az-b', 'b3': 'az-b',
    };
    const ring = buildRing(Object.keys(zones2x3));
    const topology = buildTopology(zones2x3);
    const placement = new ZoneSpreadPlacement(ring, topology);

    it('replicationFactor=3 yields 3 nodes but only 2 distinct zones (degraded)', () => {
      const decision = placement.resolve('foo', 3);
      expect(decision.nodes).toHaveLength(3);
      expect(new Set(decision.zones).size).toBe(2);
      expect(decision.degraded).toBe(true);
    });

    it('replicationFactor=2 still spreads across both zones cleanly', () => {
      const decision = placement.resolve('foo', 2);
      expect(decision.nodes).toHaveLength(2);
      expect(new Set(decision.zones).size).toBe(2);
      expect(decision.degraded).toBe(false);
    });
  });

  describe('with empty ring', () => {
    const ring = buildRing([]);
    const topology = buildTopology({});
    const placement = new ZoneSpreadPlacement(ring, topology);

    it('returns empty result', () => {
      expect(placement.resolve('foo', 3)).toEqual({
        nodes: [],
        zones: [],
        degraded: false,
      });
    });
  });

  describe('with replicationFactor <= 0', () => {
    const ring = buildRing(Object.keys(ZONES_3x3));
    const topology = buildTopology(ZONES_3x3);
    const placement = new ZoneSpreadPlacement(ring, topology);

    it('returns empty result for 0', () => {
      expect(placement.resolve('foo', 0).nodes).toEqual([]);
    });

    it('returns empty result for negative', () => {
      expect(placement.resolve('foo', -1).nodes).toEqual([]);
    });
  });

  describe('with single zone (degenerate single-AZ case)', () => {
    const zones1az = { 'a1': 'az-a', 'a2': 'az-a', 'a3': 'az-a' };
    const ring = buildRing(Object.keys(zones1az));
    const topology = buildTopology(zones1az);
    const placement = new ZoneSpreadPlacement(ring, topology);

    it('returns N replicas all in the single zone (degraded)', () => {
      const decision = placement.resolve('foo', 3);
      expect(decision.nodes).toHaveLength(3);
      expect(new Set(decision.zones).size).toBe(1);
      expect(decision.degraded).toBe(true);
    });
  });

  describe('churn stability', () => {
    it('adding a single node changes placement for any key by at most one node', () => {
      const baseRing = buildRing(Object.keys(ZONES_3x3));
      const baseTopology = buildTopology(ZONES_3x3);
      const basePlacement = new ZoneSpreadPlacement(baseRing, baseTopology);

      const addedZones = { ...ZONES_3x3, 'a4': 'az-a' };
      const newRing = buildRing(Object.keys(addedZones));
      const newTopology = buildTopology(addedZones);
      const newPlacement = new ZoneSpreadPlacement(newRing, newTopology);

      let totalDifferences = 0;
      let keysWithDifferences = 0;
      for (let i = 0; i < 200; i++) {
        const before = new Set(basePlacement.resolve(`key-${i}`, 3).nodes);
        const after = new Set(newPlacement.resolve(`key-${i}`, 3).nodes);
        // Symmetric difference / 2 = # of node changes
        const diff = [...before].filter((n) => !after.has(n)).length;
        totalDifferences += diff;
        if (diff > 0) keysWithDifferences++;
        // For any single key, at most 1 node changed.
        expect(diff).toBeLessThanOrEqual(1);
      }
      // Sanity: at least some keys SHOULD have changed (otherwise the
      // ring isn't actually being consulted).
      expect(keysWithDifferences).toBeGreaterThan(0);
    });
  });
});
