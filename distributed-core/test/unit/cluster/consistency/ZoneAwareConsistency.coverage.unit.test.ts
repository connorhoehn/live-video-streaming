/**
 * Coverage-gap tests for ZoneAwareConsistency
 * (src/cluster/consistency/ZoneAwareConsistency.ts).
 *
 * The existing test covers LOCAL_QUORUM, EACH_QUORUM (even + uneven zones),
 * replicas not spanning all configured zones, and the throw path.
 *
 * This file covers the remaining uncovered branches:
 *   121 — zone === null → continue in the byZone-building loop
 *   131 — `byZone.get(localZone) ?? []` null-coalesce fallback
 *   132 — ternary true branch: local.length === 0 → requiredAcks = 0
 *   146 — zone === null → continue in the EACH_QUORUM target loop
 */

import { computeZoneAwareThreshold } from '../../../../src/cluster/consistency/ZoneAwareConsistency';
import type { Partition } from '../../../../src/cluster/partition';

// ---------------------------------------------------------------------------
// Minimal mock for ZoneTopology
// ---------------------------------------------------------------------------

type ZoneMap = Record<string, string | null>; // nodeId → zone | null

function makeFakeTopology(zoneMap: ZoneMap) {
  return {
    getZoneFor: (nodeId: string) => zoneMap[nodeId] ?? null,
    getAllZones: () => Array.from(new Set(Object.values(zoneMap).filter(Boolean))),
    getLocalZone: () => 'za',
    getMinZonesForQuorum: () => 1,
    getZoneState: jest.fn().mockReturnValue('healthy'),
    getNodesInZone: jest.fn().mockReturnValue([]),
    on: jest.fn(), off: jest.fn(), emit: jest.fn(),
  } as any;
}

function makePartition(owner: string, replicas: string[]): Partition<unknown> {
  return {
    id: 'p1',
    keyRange: { lo: null, hi: null },
    owner,
    replicas,
    replicationPolicy: { kind: 'quorum', rf: 1 + replicas.length, r: 1, w: 1 },
    version: 1,
  };
}

// ---------------------------------------------------------------------------
// Zone === null: replica whose zone cannot be resolved (lines 121, 146)
// ---------------------------------------------------------------------------

describe('computeZoneAwareThreshold — replica with null zone', () => {
  it('LOCAL_QUORUM: drops replicas with no zone from targets (line 121 continue)', () => {
    // n-za has zone; n-unknown has no zone (null)
    const topology = makeFakeTopology({ 'n-za': 'za', 'n-unknown': null });
    const partition = makePartition('n-za', ['n-unknown']);

    const result = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'LOCAL_QUORUM',
    });

    // n-unknown is dropped, only n-za ends up in za bucket
    expect(result.targets).toEqual(['n-za']);
    expect(result.requiredAcks).toBe(1);
  });

  it('EACH_QUORUM: drops replicas with no zone from targets (line 146 continue)', () => {
    const topology = makeFakeTopology({
      'n-za': 'za',
      'n-zb': 'zb',
      'n-unknown': null,
    });
    const partition = makePartition('n-za', ['n-zb', 'n-unknown']);

    const result = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'EACH_QUORUM',
    });

    // n-unknown dropped; targets = [n-za, n-zb]
    expect(result.targets).toHaveLength(2);
    expect(result.targets).toContain('n-za');
    expect(result.targets).toContain('n-zb');
    // za: 1 replica → need 1; zb: 1 replica → need 1 → total 2
    expect(result.requiredAcks).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// LOCAL_QUORUM with zero local replicas (lines 131-133)
// ---------------------------------------------------------------------------

describe('computeZoneAwareThreshold — LOCAL_QUORUM with zero local replicas', () => {
  it('returns targets=[] and requiredAcks=0 when no replicas exist in localZone', () => {
    // All replicas are in zb; localZone is za but no replicas are there
    const topology = makeFakeTopology({ 'n-zb': 'zb', 'n-zb2': 'zb' });
    const partition = makePartition('n-zb', ['n-zb2']);

    const result = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',  // no replicas in za → byZone.get('za') returns undefined → ?? []
      level: 'LOCAL_QUORUM',
    });

    expect(result.targets).toHaveLength(0);
    expect(result.requiredAcks).toBe(0);    // local.length === 0 → 0 (line 132-133 true branch)
    expect(result.perZoneAcks).toBeUndefined();
  });
});
