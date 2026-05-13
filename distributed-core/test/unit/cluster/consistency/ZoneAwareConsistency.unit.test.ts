/**
 * Unit tests for `computeZoneAwareThreshold` (library-expansion-2 — U8).
 *
 * The helper takes a `Partition<unknown>` + a `ZoneTopology` + a local
 * zone + a level, and returns the dispatch targets + ack threshold. The
 * tests exercise every branch in the spec:
 *
 *   - LOCAL_QUORUM with 3 replicas across 3 zones
 *   - LOCAL_QUORUM with multi-replica zones
 *   - EACH_QUORUM with even/uneven zone distributions
 *   - EACH_QUORUM when partition replicas don't span all configured zones
 *   - Non-zone-aware levels throw
 */

import { computeZoneAwareThreshold } from '../../../../src/cluster/consistency/ZoneAwareConsistency';
import { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';
import type { TopologyConfig } from '../../../../src/config/BootstrapConfig';
import type { ClusterManager } from '../../../../src/cluster/ClusterManager';
import type { MembershipEntry, NodeStatus } from '../../../../src/cluster/types';
import type { Partition } from '../../../../src/cluster/partition';
import { EventEmitter } from 'events';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

interface FakeMembership {
  members: Map<string, MembershipEntry>;
  getMember(id: string): MembershipEntry | undefined;
  getAllMembers(): MembershipEntry[];
}

class FakeCluster extends EventEmitter {
  membership: FakeMembership;

  constructor() {
    super();
    const members = new Map<string, MembershipEntry>();
    this.membership = {
      members,
      getMember: (id: string) => members.get(id),
      getAllMembers: () => Array.from(members.values()),
    };
  }

  setMember(
    id: string,
    zone: string | undefined,
    status: NodeStatus = 'ALIVE',
  ): void {
    const entry: MembershipEntry = {
      id,
      status,
      lastSeen: Date.now(),
      version: 1,
      lastUpdated: Date.now(),
      ...(zone !== undefined ? { zone } : {}),
      metadata: zone !== undefined ? { zone } : undefined,
    };
    this.membership.members.set(id, entry);
  }
}

function makeTopology(
  cluster: FakeCluster,
  localId: string,
  config: TopologyConfig | undefined,
): ZoneTopology {
  return new ZoneTopology(localId, config, cluster as unknown as ClusterManager);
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
// Tests
// ---------------------------------------------------------------------------

describe('computeZoneAwareThreshold — 3 replicas across 3 zones (1 each)', () => {
  function setup(): { topology: ZoneTopology; partition: Partition<unknown> } {
    const cluster = new FakeCluster();
    cluster.setMember('n-za', 'za');
    cluster.setMember('n-zb', 'zb');
    cluster.setMember('n-zc', 'zc');
    const topology = makeTopology(cluster, 'n-za', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb', 'zc'],
    });
    const partition = makePartition('n-za', ['n-zb', 'n-zc']);
    return { topology, partition };
  }

  test('LOCAL_QUORUM in za → targets=[n-za], required=1', () => {
    const { topology, partition } = setup();
    const r = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'LOCAL_QUORUM',
    });
    expect(r.targets).toEqual(['n-za']);
    expect(r.requiredAcks).toBe(1);
    expect(r.perZoneAcks).toBeUndefined();
    topology.dispose();
  });

  test('EACH_QUORUM → targets=[all 3], required=3, perZoneAcks={za:1,zb:1,zc:1}', () => {
    const { topology, partition } = setup();
    const r = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'EACH_QUORUM',
    });
    expect(r.targets.slice().sort()).toEqual(['n-za', 'n-zb', 'n-zc']);
    expect(r.requiredAcks).toBe(3);
    expect(r.perZoneAcks).toBeDefined();
    expect(r.perZoneAcks!.get('za')).toBe(1);
    expect(r.perZoneAcks!.get('zb')).toBe(1);
    expect(r.perZoneAcks!.get('zc')).toBe(1);
    topology.dispose();
  });
});

describe('computeZoneAwareThreshold — 5 replicas across [za×3, zb×2]', () => {
  function setup(): { topology: ZoneTopology; partition: Partition<unknown> } {
    const cluster = new FakeCluster();
    cluster.setMember('a1', 'za');
    cluster.setMember('a2', 'za');
    cluster.setMember('a3', 'za');
    cluster.setMember('b1', 'zb');
    cluster.setMember('b2', 'zb');
    const topology = makeTopology(cluster, 'a1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb'],
    });
    const partition = makePartition('a1', ['a2', 'a3', 'b1', 'b2']);
    return { topology, partition };
  }

  test('LOCAL_QUORUM in za → targets=[a1,a2,a3], required=2', () => {
    const { topology, partition } = setup();
    const r = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'LOCAL_QUORUM',
    });
    expect(r.targets.slice().sort()).toEqual(['a1', 'a2', 'a3']);
    expect(r.requiredAcks).toBe(2);
    expect(r.perZoneAcks).toBeUndefined();
    topology.dispose();
  });

  test('LOCAL_QUORUM in zb → targets=[b1,b2], required=2 (full majority of 2)', () => {
    const { topology, partition } = setup();
    const r = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'zb',
      level: 'LOCAL_QUORUM',
    });
    expect(r.targets.slice().sort()).toEqual(['b1', 'b2']);
    expect(r.requiredAcks).toBe(2);
    topology.dispose();
  });

  test('EACH_QUORUM → required=2+2=4, perZoneAcks={za:2,zb:2}', () => {
    const { topology, partition } = setup();
    const r = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'EACH_QUORUM',
    });
    expect(r.targets.length).toBe(5);
    expect(r.requiredAcks).toBe(4);
    expect(r.perZoneAcks!.get('za')).toBe(2);
    expect(r.perZoneAcks!.get('zb')).toBe(2);
    topology.dispose();
  });
});

describe('computeZoneAwareThreshold — replicas do NOT span all configured zones', () => {
  test('EACH_QUORUM only requires acks from zones with replicas', () => {
    // 3 zones configured; partition replicas only span 2 of them.
    const cluster = new FakeCluster();
    cluster.setMember('a1', 'za');
    cluster.setMember('a2', 'za');
    cluster.setMember('b1', 'zb');
    // zc is configured but no replicas live there.
    const topology = makeTopology(cluster, 'a1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb', 'zc'],
    });
    const partition = makePartition('a1', ['a2', 'b1']);

    const r = computeZoneAwareThreshold({
      partition,
      zoneTopology: topology,
      localZone: 'za',
      level: 'EACH_QUORUM',
    });
    // za has 2 replicas → need 2; zb has 1 replica → need 1; zc absent.
    expect(r.requiredAcks).toBe(3);
    expect(r.perZoneAcks!.get('za')).toBe(2);
    expect(r.perZoneAcks!.get('zb')).toBe(1);
    expect(r.perZoneAcks!.has('zc')).toBe(false);
    expect(r.targets.length).toBe(3);
    topology.dispose();
  });
});

describe('computeZoneAwareThreshold — input validation', () => {
  test('throws when level is not zone-aware', () => {
    const cluster = new FakeCluster();
    cluster.setMember('n1', 'za');
    const topology = makeTopology(cluster, 'n1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za'],
    });
    const partition = makePartition('n1', []);

    expect(() =>
      computeZoneAwareThreshold({
        partition,
        zoneTopology: topology,
        localZone: 'za',
        level: 'QUORUM',
      }),
    ).toThrow(/not zone-aware/);
    topology.dispose();
  });
});
