/**
 * Unit tests for `MultiLevelQuorumStrategy`.
 *
 * Pure evaluation logic — no external deps, no I/O.
 *
 * Covers:
 *   - evaluate(): hasQuorum true/false across cluster / region / zone levels
 *   - evaluate(): 'majority' cluster strategy, 'min-nodes' cluster strategy
 *   - evaluate(): DEAD members excluded from all level evaluations
 *   - evaluate(): default opts (no options passed)
 *   - getQuorumBreakdown(): returns metadata from evaluate()
 *   - canTolerateFailures(): region failures, zone failures, node failures, combined
 */

import { MultiLevelQuorumStrategy } from '../../../../src/cluster/quorum/MultiLevelQuorumStrategy';
import type { MultiLevelQuorumOptions } from '../../../../src/cluster/quorum/types';
import type { MembershipEntry } from '../../../../src/cluster/types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMember(
  id: string,
  opts: { region?: string; zone?: string; alive?: boolean } = {},
): MembershipEntry {
  return {
    id,
    status: (opts.alive ?? true) ? 'ALIVE' : 'DEAD',
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
    metadata: {
      ...(opts.region !== undefined ? { region: opts.region } : {}),
      ...(opts.zone !== undefined ? { zone: opts.zone } : {}),
    },
  };
}

function makeOpts(
  overrides: Partial<MultiLevelQuorumOptions> = {},
): MultiLevelQuorumOptions {
  return {
    clusterLevel: { minNodes: 1, strategy: 'simple' },
    regionLevel: { requiredRegions: 1, minNodesPerRegion: 1 },
    zoneLevel: { requiredZones: 1, minNodesPerZone: 1 },
    ...overrides,
  };
}

// ─── evaluate() ───────────────────────────────────────────────────────────────

describe('MultiLevelQuorumStrategy.evaluate()', () => {
  const strategy = new MultiLevelQuorumStrategy();

  it('returns hasQuorum=true when all three levels pass', () => {
    const members = [
      makeMember('n1', { region: 'us-east', zone: 'za' }),
      makeMember('n2', { region: 'us-west', zone: 'zb' }),
    ];
    const opts = makeOpts({
      clusterLevel: { minNodes: 2, strategy: 'simple' },
      regionLevel: { requiredRegions: 2, minNodesPerRegion: 1 },
      zoneLevel: { requiredZones: 2, minNodesPerZone: 1 },
    });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(true);
  });

  it('returns hasQuorum=false when cluster level fails', () => {
    const members = [makeMember('n1', { region: 'r1', zone: 'z1' })];
    const opts = makeOpts({ clusterLevel: { minNodes: 3, strategy: 'simple' } });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(false);
  });

  it('returns hasQuorum=false when region level fails', () => {
    const members = [
      makeMember('n1', { region: 'r1', zone: 'z1' }),
      makeMember('n2', { region: 'r1', zone: 'z1' }), // both in same region
    ];
    const opts = makeOpts({
      clusterLevel: { minNodes: 2, strategy: 'simple' },
      regionLevel: { requiredRegions: 2, minNodesPerRegion: 1 },
    });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(false);
  });

  it('returns hasQuorum=false when zone level fails', () => {
    const members = [
      makeMember('n1', { region: 'r1', zone: 'z1' }),
      makeMember('n2', { region: 'r2', zone: 'z1' }), // different regions, same zone
    ];
    const opts = makeOpts({
      clusterLevel: { minNodes: 2, strategy: 'simple' },
      regionLevel: { requiredRegions: 2, minNodesPerRegion: 1 },
      zoneLevel: { requiredZones: 2, minNodesPerZone: 1 },
    });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(false);
  });

  it('excludes DEAD members from all levels', () => {
    const members = [
      makeMember('n1', { region: 'r1', zone: 'z1' }),
      makeMember('n2', { region: 'r2', zone: 'z2', alive: false }),
    ];
    const opts = makeOpts({
      clusterLevel: { minNodes: 2, strategy: 'simple' },
      regionLevel: { requiredRegions: 2, minNodesPerRegion: 1 },
    });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(false);
  });

  it('"majority" cluster strategy requires floor(n/2)+1 nodes', () => {
    // 3 members → majority = 2; should pass with 3 alive
    const members = [
      makeMember('n1', { region: 'r1', zone: 'z1' }),
      makeMember('n2', { region: 'r1', zone: 'z1' }),
      makeMember('n3', { region: 'r1', zone: 'z1' }),
    ];
    const opts = makeOpts({
      clusterLevel: { minNodes: 2, strategy: 'majority' },
    });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(true);
  });

  it('"majority" strategy fails when there are no alive nodes', () => {
    // 0 alive → majority = floor(0/2)+1 = 1; 0 >= 1 → false
    const members = [makeMember('n1', { region: 'r1', zone: 'z1', alive: false })];
    const opts = makeOpts({
      clusterLevel: { minNodes: 1, strategy: 'majority' },
    });
    expect(strategy.evaluate(members, opts).hasQuorum).toBe(false);
  });

  it('uses default opts when none supplied', () => {
    // Default: minNodes=1, requiredRegions=1, requiredZones=1 — single ALIVE member passes
    const members = [makeMember('n1')];
    expect(strategy.evaluate(members).hasQuorum).toBe(true);
  });

  it('members without region/zone metadata are grouped as "unknown"', () => {
    const members = [makeMember('n1')]; // no region/zone metadata
    const result = strategy.evaluate(members, makeOpts());
    const meta = result.metadata as any;
    expect(meta.regionQuorum.count).toBeGreaterThanOrEqual(1);
  });

  it('exposes currentCount and requiredCount in result', () => {
    const members = [
      makeMember('n1', { region: 'r1', zone: 'z1' }),
      makeMember('n2', { region: 'r2', zone: 'z2' }),
    ];
    const result = strategy.evaluate(members, makeOpts({ clusterLevel: { minNodes: 2, strategy: 'simple' } }));
    expect(result.currentCount).toBe(2);
    expect(result.requiredCount).toBe(2);
  });
});

// ─── getQuorumBreakdown() ─────────────────────────────────────────────────────

describe('MultiLevelQuorumStrategy.getQuorumBreakdown()', () => {
  const strategy = new MultiLevelQuorumStrategy();

  it('returns metadata with clusterQuorum, regionQuorum, zoneQuorum, breakdown', () => {
    const members = [makeMember('n1', { region: 'r1', zone: 'z1' })];
    const opts = makeOpts();
    const breakdown = strategy.getQuorumBreakdown(members, opts);
    expect(breakdown).toBeDefined();
    expect(breakdown).toHaveProperty('clusterQuorum');
    expect(breakdown).toHaveProperty('regionQuorum');
    expect(breakdown).toHaveProperty('zoneQuorum');
    expect(breakdown).toHaveProperty('breakdown');
  });
});

// ─── canTolerateFailures() ────────────────────────────────────────────────────

describe('MultiLevelQuorumStrategy.canTolerateFailures()', () => {
  const strategy = new MultiLevelQuorumStrategy();

  const cluster = [
    makeMember('n1', { region: 'r1', zone: 'z1' }),
    makeMember('n2', { region: 'r1', zone: 'z1' }),
    makeMember('n3', { region: 'r2', zone: 'z2' }),
    makeMember('n4', { region: 'r2', zone: 'z2' }),
    makeMember('n5', { region: 'r3', zone: 'z3' }),
    makeMember('n6', { region: 'r3', zone: 'z3' }),
  ];

  const opts = makeOpts({
    clusterLevel: { minNodes: 3, strategy: 'simple' },
    regionLevel: { requiredRegions: 2, minNodesPerRegion: 1 },
    zoneLevel: { requiredZones: 2, minNodesPerZone: 1 },
  });

  it('returns true when the cluster can absorb the specified node failures', () => {
    // 6 nodes → lose 2 → 4 remain → 4 >= minNodes=3
    expect(strategy.canTolerateFailures(cluster, opts, { nodes: 2 })).toBe(true);
  });

  it('returns false when node failures drop below minimum', () => {
    // 6 nodes → lose 4 → 2 remain < minNodes=3
    expect(strategy.canTolerateFailures(cluster, opts, { nodes: 4 })).toBe(false);
  });

  it('returns true when zone failures still leave enough zones', () => {
    // Lose 1 zone → 2 remaining zones → passes requiredZones=2
    expect(strategy.canTolerateFailures(cluster, opts, { zones: 1 })).toBe(true);
  });

  it('returns false when zone failures drop below requiredZones', () => {
    // Lose 2 zones → 1 remaining → fails requiredZones=2
    expect(strategy.canTolerateFailures(cluster, opts, { zones: 2 })).toBe(false);
  });

  it('returns true when region failures still leave enough regions', () => {
    expect(strategy.canTolerateFailures(cluster, opts, { regions: 1 })).toBe(true);
  });

  it('handles empty failures object (no-op)', () => {
    expect(strategy.canTolerateFailures(cluster, opts, {})).toBe(true);
  });
});
