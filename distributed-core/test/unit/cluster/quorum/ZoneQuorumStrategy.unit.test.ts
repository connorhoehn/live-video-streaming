/**
 * Unit tests for `ZoneQuorumStrategy` — untested public methods.
 *
 * The existing `advanced-quorum-strategies.unit.test.ts` has one property-check
 * test for `evaluate()`. These tests target the four public methods that have
 * zero coverage:
 *
 *   - canHandleZoneFailures: filters out failed zones, re-evaluates
 *   - getOptimalZoneDistribution: min-nodes-first, then round-robin remainder
 *   - recommendZoneConfiguration: returns config shaped for basic/high/extreme
 *   - analyzeZoneBalance: isBalanced flag, imbalanceScore, recommendations
 *
 * Also adds targeted `evaluate()` tests to verify the actual boolean result
 * rather than just property existence.
 */

import { ZoneQuorumStrategy } from '../../../../src/cluster/quorum/ZoneQuorumStrategy';
import type { ZoneQuorumOptions } from '../../../../src/cluster/quorum/types';
import type { MembershipEntry } from '../../../../src/cluster/types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMember(id: string, zone: string, alive = true): MembershipEntry {
  return {
    id,
    status: alive ? 'ALIVE' : 'DEAD',
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
    metadata: { zone },
  };
}

function makeOpts(overrides: Partial<ZoneQuorumOptions> = {}): ZoneQuorumOptions {
  return {
    requiredZones: 2,
    minNodesPerZone: 1,
    crossZoneReplication: false,
    faultTolerance: { maxZoneFailures: 0, gracefulDegradation: true },
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ZoneQuorumStrategy', () => {
  const strategy = new ZoneQuorumStrategy();

  // ─── evaluate (boolean correctness) ────────────────────────────────────

  describe('evaluate', () => {
    it('returns hasQuorum=true when all zone requirements are met', () => {
      const members = [makeMember('n1', 'za'), makeMember('n2', 'zb')];
      const result = strategy.evaluate(members, makeOpts({ requiredZones: 2 }));
      expect(result.hasQuorum).toBe(true);
    });

    it('returns hasQuorum=false when fewer active zones than required', () => {
      const members = [makeMember('n1', 'za'), makeMember('n2', 'za')]; // both in same zone
      const result = strategy.evaluate(members, makeOpts({ requiredZones: 2 }));
      expect(result.hasQuorum).toBe(false);
    });

    it('excludes DEAD members from zone calculation', () => {
      const members = [
        makeMember('n1', 'za'),
        makeMember('n2', 'zb', false), // dead
      ];
      const result = strategy.evaluate(members, makeOpts({ requiredZones: 2 }));
      expect(result.hasQuorum).toBe(false); // only 1 alive zone
    });

    it('returns hasQuorum=false when zone has fewer nodes than minNodesPerZone', () => {
      const members = [makeMember('n1', 'za'), makeMember('n2', 'zb')];
      const result = strategy.evaluate(members, makeOpts({ requiredZones: 2, minNodesPerZone: 2 }));
      expect(result.hasQuorum).toBe(false);
    });

    it('members without zone metadata are grouped as "unknown"', () => {
      const noZone: MembershipEntry = {
        id: 'nx', status: 'ALIVE', lastSeen: Date.now(), version: 1, lastUpdated: Date.now(),
        metadata: undefined,
      };
      const result = strategy.evaluate([noZone], makeOpts({ requiredZones: 1 }));
      expect((result.metadata as any).zoneDistribution).toHaveProperty('unknown');
    });
  });

  // ─── canHandleZoneFailures ─────────────────────────────────────────────

  describe('canHandleZoneFailures', () => {
    const members = [
      makeMember('n1', 'za'),
      makeMember('n2', 'zb'),
      makeMember('n3', 'zc'),
    ];

    it('returns true when surviving zones still satisfy requiredZones', () => {
      const opts = makeOpts({ requiredZones: 2 });
      // losing 'zc' leaves za+zb — 2 zones, meets requirement
      expect(strategy.canHandleZoneFailures(members, opts, ['zc'])).toBe(true);
    });

    it('returns false when too many zones have failed', () => {
      const opts = makeOpts({ requiredZones: 2 });
      // losing za+zb leaves only zc — 1 zone < 2 required
      expect(strategy.canHandleZoneFailures(members, opts, ['za', 'zb'])).toBe(false);
    });

    it('returns false when remaining zone has fewer nodes than minNodesPerZone', () => {
      const opts = makeOpts({ requiredZones: 1, minNodesPerZone: 2 });
      // each zone has 1 node; losing za leaves zb(1) and zc(1) — both < minNodesPerZone=2
      expect(strategy.canHandleZoneFailures(members, opts, ['za', 'zb'])).toBe(false);
    });
  });

  // ─── getOptimalZoneDistribution ────────────────────────────────────────

  describe('getOptimalZoneDistribution', () => {
    it('assigns minNodesPerZone to each zone first', () => {
      const opts = makeOpts({ requiredZones: 3, minNodesPerZone: 1 });
      const dist = strategy.getOptimalZoneDistribution(3, ['za', 'zb', 'zc'], opts);
      expect(dist['za']).toBeGreaterThanOrEqual(1);
      expect(dist['zb']).toBeGreaterThanOrEqual(1);
      expect(dist['zc']).toBeGreaterThanOrEqual(1);
    });

    it('distributes extra nodes round-robin', () => {
      const opts = makeOpts({ requiredZones: 2, minNodesPerZone: 1 });
      // 5 nodes across 2 zones: base = 1+1=2, remaining=3, round-robin: za+2, zb+1
      const dist = strategy.getOptimalZoneDistribution(5, ['za', 'zb'], opts);
      const total = Object.values(dist).reduce((s, n) => s + n, 0);
      expect(total).toBe(5);
    });

    it('respects preferredZones ordering', () => {
      const opts = makeOpts({ requiredZones: 2, minNodesPerZone: 1, preferredZones: ['zb', 'za'] });
      const dist = strategy.getOptimalZoneDistribution(3, ['za', 'zb'], opts);
      // zb is preferred first, so it should receive the extra node
      expect(dist['zb']).toBeGreaterThanOrEqual(dist['za']!);
    });
  });

  // ─── recommendZoneConfiguration ────────────────────────────────────────

  describe('recommendZoneConfiguration', () => {
    const zones = ['za', 'zb', 'zc', 'zd', 'ze'];

    it('"basic" returns requiredZones=2 and maxZoneFailures=1', () => {
      const cfg = strategy.recommendZoneConfiguration(zones, 'basic');
      expect(cfg.requiredZones).toBe(2);
      expect(cfg.faultTolerance.maxZoneFailures).toBe(1);
    });

    it('"high" returns requiredZones=3 and minNodesPerZone=2', () => {
      const cfg = strategy.recommendZoneConfiguration(zones, 'high');
      expect(cfg.requiredZones).toBe(3);
      expect(cfg.minNodesPerZone).toBe(2);
    });

    it('"extreme" returns requiredZones=5 and minNodesPerZone=3', () => {
      const cfg = strategy.recommendZoneConfiguration(zones, 'extreme');
      expect(cfg.requiredZones).toBe(5);
      expect(cfg.minNodesPerZone).toBe(3);
      expect(cfg.faultTolerance.maxZoneFailures).toBe(2);
    });

    it('"basic" caps requiredZones at available zones', () => {
      const cfg = strategy.recommendZoneConfiguration(['za'], 'basic');
      expect(cfg.requiredZones).toBe(1);
    });
  });

  // ─── analyzeZoneBalance ────────────────────────────────────────────────

  describe('analyzeZoneBalance', () => {
    it('returns isBalanced=true for an evenly distributed cluster', () => {
      const members = [
        makeMember('n1', 'za'), makeMember('n2', 'za'),
        makeMember('n3', 'zb'), makeMember('n4', 'zb'),
      ];
      const result = strategy.analyzeZoneBalance(members);
      expect(result.isBalanced).toBe(true);
      expect(result.imbalanceScore).toBe(0);
    });

    it('returns isBalanced=false and recommendations for heavily skewed distribution', () => {
      const members = [
        makeMember('n1', 'za'), makeMember('n2', 'za'), makeMember('n3', 'za'),
        makeMember('n4', 'za'), makeMember('n5', 'za'),
        makeMember('n6', 'zb'), // 5 vs 1
      ];
      const result = strategy.analyzeZoneBalance(members);
      expect(result.isBalanced).toBe(false);
      expect(result.recommendations.length).toBeGreaterThan(0);
    });

    it('returns isBalanced=false and recommendation when no active zones', () => {
      const result = strategy.analyzeZoneBalance([]);
      expect(result.isBalanced).toBe(false);
      expect(result.recommendations).toContain('No active zones detected');
    });
  });
});
