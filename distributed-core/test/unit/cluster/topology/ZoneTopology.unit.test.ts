/**
 * Unit tests for ZoneTopology — the canonical zone query surface added
 * in P1 of the multi-AZ rollout.
 *
 * The cluster argument is stubbed: ZoneTopology only needs a
 * `membership.getMember`, `membership.getAllMembers`, and the ability
 * to register/emit `'membership:updated'`. We use a tiny EventEmitter
 * shim so tests don't have to spin up a real ClusterManager.
 */

import { EventEmitter } from 'events';
import { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';
import type { TopologyConfig } from '../../../../src/config/BootstrapConfig';
import type { MembershipEntry, NodeStatus } from '../../../../src/cluster/types';
import type { ClusterManager } from '../../../../src/cluster/ClusterManager';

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

  removeMember(id: string): void {
    this.membership.members.delete(id);
  }

  fireMembershipUpdated(): void {
    this.emit('membership:updated', this.membership.members);
  }
}

function makeTopology(cluster: FakeCluster, localId: string, config: TopologyConfig | undefined): ZoneTopology {
  return new ZoneTopology(localId, config, cluster as unknown as ClusterManager);
}

describe('ZoneTopology', () => {
  describe('getLocalZone()', () => {
    it("returns config's localZone when set", () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getLocalZone()).toBe('az-a');
      zt.dispose();
    });

    it("defaults to 'default' when topology is undefined", () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', undefined);
      expect(zt.getLocalZone()).toBe('default');
      zt.dispose();
    });

    it("defaults to 'default' for single-az without localZone", () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', { mode: 'single-az' });
      expect(zt.getLocalZone()).toBe('default');
      zt.dispose();
    });
  });

  describe('getAllZones()', () => {
    it('returns the configured expectedZones', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getAllZones()).toEqual(['az-a', 'az-b', 'az-c']);
      zt.dispose();
    });

    it('falls back to [localZone] for single-AZ', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', undefined);
      expect(zt.getAllZones()).toEqual(['default']);
      zt.dispose();
    });
  });

  describe('getMinZonesForQuorum()', () => {
    it('defaults to floor(N/2)+1: 3 zones → 2', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getMinZonesForQuorum()).toBe(2);
      zt.dispose();
    });

    it('defaults to floor(N/2)+1: 5 zones → 3', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c', 'az-d', 'az-e'],
      });
      expect(zt.getMinZonesForQuorum()).toBe(3);
      zt.dispose();
    });

    it('honors explicit minZonesForQuorum', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
        minZonesForQuorum: 3,
      });
      expect(zt.getMinZonesForQuorum()).toBe(3);
      zt.dispose();
    });
  });

  describe('getZoneFor()', () => {
    it('returns zone for a known node', () => {
      const cluster = new FakeCluster();
      cluster.setMember('node-1', 'az-b');
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getZoneFor('node-1')).toBe('az-b');
      zt.dispose();
    });

    it('returns null for unknown node', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getZoneFor('ghost')).toBeNull();
      zt.dispose();
    });

    it('returns null for node without zone', () => {
      const cluster = new FakeCluster();
      cluster.setMember('node-1', undefined);
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getZoneFor('node-1')).toBeNull();
      zt.dispose();
    });

    it('returns localZone for the local node id even when not yet in membership', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(zt.getZoneFor('node-0')).toBe('az-a');
      zt.dispose();
    });
  });

  describe('getNodesInZone()', () => {
    it('filters by zone, includes all statuses', () => {
      const cluster = new FakeCluster();
      cluster.setMember('node-1', 'az-a', 'ALIVE');
      cluster.setMember('node-2', 'az-a', 'SUSPECT');
      cluster.setMember('node-3', 'az-a', 'DEAD');
      cluster.setMember('node-4', 'az-b', 'ALIVE');
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b'],
      });
      const inA = zt.getNodesInZone('az-a').sort();
      // Local node-0 is in az-a too and should be included.
      expect(inA).toEqual(['node-0', 'node-1', 'node-2', 'node-3']);
      expect(zt.getNodesInZone('az-b')).toEqual(['node-4']);
      zt.dispose();
    });
  });

  describe('getZoneState()', () => {
    function setup(localZone: string, expectedZones: string[]): { cluster: FakeCluster; zt: ZoneTopology } {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone,
        expectedZones,
      });
      return { cluster, zt };
    }

    it("returns 'healthy' when at least one ALIVE node exists", () => {
      const { cluster, zt } = setup('az-a', ['az-a', 'az-b']);
      cluster.setMember('node-1', 'az-b', 'ALIVE');
      cluster.setMember('node-2', 'az-b', 'SUSPECT');
      expect(zt.getZoneState('az-b')).toBe('healthy');
      zt.dispose();
    });

    it("returns 'degraded' when only SUSPECT nodes exist", () => {
      const { cluster, zt } = setup('az-a', ['az-a', 'az-b']);
      cluster.setMember('node-1', 'az-b', 'SUSPECT');
      cluster.setMember('node-2', 'az-b', 'SUSPECT');
      expect(zt.getZoneState('az-b')).toBe('degraded');
      zt.dispose();
    });

    it("returns 'down' when all nodes are DEAD", () => {
      const { cluster, zt } = setup('az-a', ['az-a', 'az-b']);
      cluster.setMember('node-1', 'az-b', 'DEAD');
      cluster.setMember('node-2', 'az-b', 'DEAD');
      expect(zt.getZoneState('az-b')).toBe('down');
      zt.dispose();
    });

    it("returns 'down' for an empty zone", () => {
      const { zt } = setup('az-a', ['az-a', 'az-b']);
      expect(zt.getZoneState('az-b')).toBe('down');
      zt.dispose();
    });

    it("returns 'healthy' for the local zone even before its membership entry exists", () => {
      const { zt } = setup('az-a', ['az-a', 'az-b']);
      expect(zt.getZoneState('az-a')).toBe('healthy');
      zt.dispose();
    });
  });

  describe("'zone-state-changed' event", () => {
    it('fires on healthy → degraded transition', () => {
      const cluster = new FakeCluster();
      // Seed an ALIVE node in az-b first so initial state is 'healthy'.
      cluster.setMember('node-1', 'az-b', 'ALIVE');
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b'],
      });

      const events: Array<{ zone: string; from: string; to: string }> = [];
      zt.on('zone-state-changed', (evt) => events.push(evt));

      // Transition az-b to degraded (only SUSPECT).
      cluster.setMember('node-1', 'az-b', 'SUSPECT');
      cluster.fireMembershipUpdated();

      expect(events).toEqual([{ zone: 'az-b', from: 'healthy', to: 'degraded' }]);
      zt.dispose();
    });

    it('fires on healthy → degraded → down sequence', () => {
      const cluster = new FakeCluster();
      cluster.setMember('node-1', 'az-b', 'ALIVE');
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b'],
      });

      const events: Array<{ zone: string; from: string; to: string }> = [];
      zt.on('zone-state-changed', (evt) => events.push(evt));

      cluster.setMember('node-1', 'az-b', 'SUSPECT');
      cluster.fireMembershipUpdated();

      cluster.setMember('node-1', 'az-b', 'DEAD');
      cluster.fireMembershipUpdated();

      expect(events).toEqual([
        { zone: 'az-b', from: 'healthy', to: 'degraded' },
        { zone: 'az-b', from: 'degraded', to: 'down' },
      ]);
      zt.dispose();
    });

    it('does NOT fire when state is unchanged', () => {
      const cluster = new FakeCluster();
      cluster.setMember('node-1', 'az-b', 'ALIVE');
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b'],
      });

      const events: Array<unknown> = [];
      zt.on('zone-state-changed', (evt) => events.push(evt));

      // Add another ALIVE node — still 'healthy', no transition.
      cluster.setMember('node-2', 'az-b', 'ALIVE');
      cluster.fireMembershipUpdated();

      expect(events).toHaveLength(0);
      zt.dispose();
    });
  });

  describe('getHealthyZones()', () => {
    it('returns only zones currently classified healthy', () => {
      const cluster = new FakeCluster();
      cluster.setMember('node-1', 'az-b', 'SUSPECT');
      cluster.setMember('node-2', 'az-c', 'ALIVE');
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      // az-a is healthy because of the local node; az-b is degraded; az-c is healthy.
      expect(zt.getHealthyZones().sort()).toEqual(['az-a', 'az-c']);
      zt.dispose();
    });
  });

  describe('isMultiAz()', () => {
    it('returns true for multi-az config', () => {
      const cluster = new FakeCluster();
      const zt = makeTopology(cluster, 'node-0', {
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b'],
      });
      expect(zt.isMultiAz()).toBe(true);
      zt.dispose();
    });

    it('returns false for single-az or undefined config', () => {
      const cluster = new FakeCluster();
      const zt1 = makeTopology(cluster, 'node-0', { mode: 'single-az' });
      expect(zt1.isMultiAz()).toBe(false);
      zt1.dispose();

      const zt2 = makeTopology(cluster, 'node-0', undefined);
      expect(zt2.isMultiAz()).toBe(false);
      zt2.dispose();
    });
  });
});
