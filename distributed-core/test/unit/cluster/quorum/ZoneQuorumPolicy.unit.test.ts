/**
 * Unit tests for ZoneQuorumPolicy (P3b).
 *
 * Verifies majority-nodes and majority-zones decision modes across a
 * variety of acking-set shapes. Tests both balanced (3+3+3) and
 * asymmetric (3+1+1, 2+2+1) layouts where the two modes diverge.
 */

import {
  ZoneQuorumPolicy,
  QuorumMode,
} from '../../../../src/cluster/quorum/ZoneQuorumPolicy';
import type { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Structural ZoneTopology stub. Only the methods consumed by
 * ZoneQuorumPolicy are implemented.
 */
function buildTopology(
  zoneOf: Record<string, string>,
  localZone: string,
  allZones: string[],
  minZonesForQuorum?: number,
): ZoneTopology {
  return {
    getLocalZone: () => localZone,
    getZoneFor: (id: string) => zoneOf[id] ?? null,
    getAllZones: () => [...allZones],
    getMinZonesForQuorum: () => minZonesForQuorum ?? Math.floor(allZones.length / 2) + 1,
  } as unknown as ZoneTopology;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ZoneQuorumPolicy — majority-nodes mode', () => {
  it('5-node cluster with 3 acks (incl self) is satisfied', () => {
    const topology = buildTopology(
      { a: 'az-a', b: 'az-a', c: 'az-b', d: 'az-b', e: 'az-c' },
      'az-a',
      ['az-a', 'az-b', 'az-c'],
    );
    const policy = new ZoneQuorumPolicy(topology, 'majority-nodes');
    const decision = policy.evaluate(['a', 'b', 'c'], 5, /* selfIncluded */ true);
    expect(decision.satisfied).toBe(true);
    expect(decision.threshold).toBe(3);
    expect(decision.ackCount).toBe(3);
  });

  it('5-node cluster with 2 acks (incl self) is NOT satisfied', () => {
    const topology = buildTopology(
      { a: 'az-a', b: 'az-a' },
      'az-a',
      ['az-a', 'az-b', 'az-c'],
    );
    const policy = new ZoneQuorumPolicy(topology, 'majority-nodes');
    const decision = policy.evaluate(['a', 'b'], 5, true);
    expect(decision.satisfied).toBe(false);
    expect(decision.reason).toContain('majority-nodes');
  });

  it('selfIncluded=false adds 1 to ackCount', () => {
    const topology = buildTopology({ a: 'az-a', b: 'az-b' }, 'az-c', ['az-a', 'az-b', 'az-c']);
    const policy = new ZoneQuorumPolicy(topology, 'majority-nodes');
    const decision = policy.evaluate(['a', 'b'], 3, /* selfIncluded */ false);
    expect(decision.ackCount).toBe(3); // a + b + self
    expect(decision.satisfied).toBe(true);
  });
});

describe('ZoneQuorumPolicy — majority-zones mode', () => {
  describe('3+3+3 balanced cluster (3 zones, threshold=2)', () => {
    const zoneOf = {
      a1: 'az-a', a2: 'az-a', a3: 'az-a',
      b1: 'az-b', b2: 'az-b', b3: 'az-b',
      c1: 'az-c', c2: 'az-c', c3: 'az-c',
    };
    const topology = buildTopology(zoneOf, 'az-a', ['az-a', 'az-b', 'az-c']);
    const policy = new ZoneQuorumPolicy(topology, 'majority-zones');

    it('acks from 1 zone is NOT satisfied', () => {
      // Self in az-a, acks all in az-a → only 1 zone.
      const decision = policy.evaluate(['a2', 'a3'], 9, true);
      expect(decision.satisfied).toBe(false);
      expect(decision.ackedZones).toEqual(['az-a']);
      expect(decision.missingZones.sort()).toEqual(['az-b', 'az-c']);
    });

    it('acks from 2 zones IS satisfied', () => {
      const decision = policy.evaluate(['a2', 'b1'], 9, true);
      expect(decision.satisfied).toBe(true);
      expect(decision.ackedZones.sort()).toEqual(['az-a', 'az-b']);
    });

    it('acks from all 3 zones IS satisfied', () => {
      const decision = policy.evaluate(['a2', 'b1', 'c1'], 9, true);
      expect(decision.satisfied).toBe(true);
      expect(decision.ackedZones.sort()).toEqual(['az-a', 'az-b', 'az-c']);
    });
  });

  describe('3+1+1 asymmetric cluster — single-zone-only acks rejected', () => {
    const zoneOf = {
      a1: 'az-a', a2: 'az-a', a3: 'az-a',
      b1: 'az-b',
      c1: 'az-c',
    };
    const topology = buildTopology(zoneOf, 'az-a', ['az-a', 'az-b', 'az-c']);
    const policy = new ZoneQuorumPolicy(topology, 'majority-zones');

    it('all 3 nodes from az-a (incl self) is NOT satisfied — only 1 zone', () => {
      const decision = policy.evaluate(['a2', 'a3'], 5, /* selfIncluded */ true);
      expect(decision.satisfied).toBe(false);
      expect(decision.ackedZones).toEqual(['az-a']);
      // This is the canonical "majority-nodes lets az-a alone grant unilaterally"
      // scenario; zone-quorum closes it.
    });

    it('1 node from az-a + 1 node from az-b IS satisfied (2 zones)', () => {
      const decision = policy.evaluate(['a2', 'b1'], 5, true);
      expect(decision.satisfied).toBe(true);
    });
  });

  describe('configured minZonesForQuorum override', () => {
    const zoneOf = { a: 'az-a', b: 'az-b', c: 'az-c' };
    const topology = buildTopology(
      zoneOf,
      'az-a',
      ['az-a', 'az-b', 'az-c'],
      /* minZonesForQuorum */ 3,
    );
    const policy = new ZoneQuorumPolicy(topology, 'majority-zones');

    it('threshold respects configured minZonesForQuorum (all-zones)', () => {
      // 2 zones present — fails when min is 3.
      const partial = policy.evaluate(['b'], 3, true);
      expect(partial.satisfied).toBe(false);
      expect(partial.threshold).toBe(3);

      // All 3 zones — passes.
      const full = policy.evaluate(['b', 'c'], 3, true);
      expect(full.satisfied).toBe(true);
    });
  });

  describe('decision metadata', () => {
    const topology = buildTopology(
      { a: 'az-a', b: 'az-b' },
      'az-c',
      ['az-a', 'az-b', 'az-c'],
    );
    const policy = new ZoneQuorumPolicy(topology, 'majority-zones');

    it('populates ackedZones, missingZones, ackCount, threshold, mode', () => {
      const decision = policy.evaluate(['a'], 3, /* selfIncluded */ false);
      // Self is in az-c, ack from az-a → 2 zones acked.
      expect(decision.ackedZones.sort()).toEqual(['az-a', 'az-c']);
      expect(decision.missingZones).toEqual(['az-b']);
      expect(decision.ackCount).toBe(2);
      expect(decision.threshold).toBe(2);
      expect(decision.mode).toBe('majority-zones');
      expect(decision.satisfied).toBe(true);
    });
  });

  describe('unknown node zone handled gracefully', () => {
    const topology = buildTopology({ a: 'az-a' }, 'az-a', ['az-a', 'az-b', 'az-c']);
    const policy = new ZoneQuorumPolicy(topology, 'majority-zones');

    it('nodes with no zone mapping do not contribute a phantom zone', () => {
      // 'unknown' has no mapping; it shouldn't count as a distinct zone.
      const decision = policy.evaluate(['unknown'], 3, /* selfIncluded */ true);
      // Self is in az-a; ack from 'unknown' (no zone) — only az-a counted.
      expect(decision.ackedZones).toEqual(['az-a']);
      expect(decision.satisfied).toBe(false);
    });
  });
});
