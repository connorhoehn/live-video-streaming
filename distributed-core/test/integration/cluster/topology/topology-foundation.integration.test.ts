/**
 * topology-foundation.integration.test.ts
 *
 * Wiring tests for P1 of the multi-AZ rollout. Verifies that:
 *
 *  1. A 9-node 3+3+3 multi-AZ cluster can bring up cleanly via the
 *     RaftClusterHarness topology layout option.
 *  2. ClusterManager stamps zone on outbound membership records and
 *     validates inbound updates against `expectedZones`.
 *  3. ZoneTopology classifies zone state correctly and emits
 *     `'zone-state-changed'` on transitions.
 *  4. Single-AZ deployments are unchanged — the harness without a
 *     `topology` option produces a working cluster with no zone
 *     awareness.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { ClusterManager } from '../../../../src/cluster/ClusterManager';
import { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';
import { BootstrapConfig } from '../../../../src/config/BootstrapConfig';
import { InMemoryAdapter } from '../../../../src/transport/adapters/InMemoryAdapter';
import type { NodeInfo } from '../../../../src/cluster/types';

jest.setTimeout(30_000);

describe('Topology foundation (multi-AZ P1)', () => {
  describe('3+3+3 cluster bring-up', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(9, {
        topology: {
          'az-a': [0, 1, 2],
          'az-b': [3, 4, 5],
          'az-c': [6, 7, 8],
        },
        // Slightly relaxed timing because 9 nodes converge slower than 3.
        electionTimeoutMinMs: 200,
        electionTimeoutMaxMs: 400,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('every node is configured with mode multi-az and the right zone', () => {
      const expectedZones = ['az-a', 'az-b', 'az-c'];
      for (let i = 0; i < 9; i++) {
        const node = harness.getNode(i);
        const expected = i < 3 ? 'az-a' : i < 6 ? 'az-b' : 'az-c';
        expect(node.zone).toBe(expected);
        expect(node.zoneTopology).toBeInstanceOf(ZoneTopology);
        expect(node.zoneTopology!.getLocalZone()).toBe(expected);
        expect(node.zoneTopology!.isMultiAz()).toBe(true);
        expect(node.zoneTopology!.getAllZones().sort()).toEqual([...expectedZones].sort());
        expect(node.clusterManager.getZone()).toBe(expected);
      }
    });

    it('every node sees every other node mapped to the correct zone', async () => {
      // Wait for full membership convergence. To accelerate convergence
      // we push immediate gossip rounds while polling — without this,
      // 9-node InMemory cluster bring-up can take 10s+ on a busy CI.
      const allNodeIds = harness.nodes.map((n) => n.id);
      const start = Date.now();
      let allKnown = false;
      while (Date.now() - start < 12_000) {
        // Force everyone to broadcast what they know about themselves.
        for (const n of harness.nodes) {
          // sendImmediateGossip uses recentUpdates if any, else gossips
          // local node info. This is what the periodic timer does too.
          await n.clusterManager.sendImmediateGossip().catch(() => {});
        }
        allKnown = harness.nodes.every((n) => {
          for (const id of allNodeIds) {
            if (id === n.id) continue;
            if (n.clusterManager.membership.getMember(id) === undefined) return false;
          }
          return true;
        });
        if (allKnown) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Don't fail the assertion silently — surface convergence failure.
      for (const n of harness.nodes) {
        const seen = allNodeIds.filter(
          (id) => id !== n.id && n.clusterManager.membership.getMember(id) !== undefined,
        ).length;
        expect(seen).toBe(allNodeIds.length - 1);
      }

      for (let i = 0; i < 9; i++) {
        const local = harness.getNode(i);
        for (let j = 0; j < 9; j++) {
          if (i === j) continue;
          const otherId = harness.getNode(j).id;
          const expectedZone = j < 3 ? 'az-a' : j < 6 ? 'az-b' : 'az-c';
          expect(local.zoneTopology!.getZoneFor(otherId)).toBe(expectedZone);
        }
      }
    });

    it('outbound NodeInfo includes the first-class zone field', () => {
      const node = harness.getNode(0);
      const info = node.clusterManager.getLocalNodeInfo();
      expect(info.zone).toBe('az-a');
      expect(info.metadata?.zone).toBe('az-a');
    });

    it('getMinZonesForQuorum defaults to 2 for 3 zones', () => {
      const node = harness.getNode(0);
      expect(node.zoneTopology!.getMinZonesForQuorum()).toBe(2);
    });
  });

  describe('membership validation (multi-AZ)', () => {
    afterEach(() => {
      InMemoryAdapter.clearRegistry();
    });

    it('drops gossip records with missing zone in multi-az mode', () => {
      const adapter = new InMemoryAdapter({ id: 'mv-0', address: '127.0.0.1', port: 7000 });
      const config = BootstrapConfig.create({
        topology: {
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b'],
        },
      });
      const cm = new ClusterManager('mv-0', adapter, config);

      const recordWithoutZone: NodeInfo = {
        id: 'rogue',
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        // no zone
      };

      expect(cm.validateIncomingMembership(recordWithoutZone)).toBe(false);
    });

    it('drops records with unknown zone when allowExtraZones is false', () => {
      const adapter = new InMemoryAdapter({ id: 'mv-1', address: '127.0.0.1', port: 7001 });
      const config = BootstrapConfig.create({
        topology: {
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b'],
        },
      });
      const cm = new ClusterManager('mv-1', adapter, config);

      const recordExtraZone: NodeInfo = {
        id: 'rogue',
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        zone: 'az-c',
      };

      expect(cm.validateIncomingMembership(recordExtraZone)).toBe(false);
    });

    it('accepts records with unknown zone when allowExtraZones is true', () => {
      const adapter = new InMemoryAdapter({ id: 'mv-2', address: '127.0.0.1', port: 7002 });
      const config = BootstrapConfig.create({
        topology: {
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b'],
          allowExtraZones: true,
        },
      });
      const cm = new ClusterManager('mv-2', adapter, config);

      const recordExtraZone: NodeInfo = {
        id: 'rogue',
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        zone: 'az-c',
      };

      let extraZoneEvents = 0;
      cm.on('topology:extra-zone', () => {
        extraZoneEvents++;
      });

      expect(cm.validateIncomingMembership(recordExtraZone)).toBe(true);
      expect(extraZoneEvents).toBe(1);
    });

    it('always accepts in single-AZ mode', () => {
      const adapter = new InMemoryAdapter({ id: 'mv-3', address: '127.0.0.1', port: 7003 });
      const cfg = BootstrapConfig.create();
      const cm = new ClusterManager('mv-3', adapter, cfg);

      const recordWithoutZone: NodeInfo = {
        id: 'peer',
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
      };
      expect(cm.validateIncomingMembership(recordWithoutZone)).toBe(true);
    });
  });

  describe('zone-state derivation', () => {
    it("transitions through 'healthy' → 'degraded' → 'down' as members in a zone die", async () => {
      // Use an isolated ClusterManager + ZoneTopology (no peer gossip) so we
      // can drive membership status deterministically. This exercises the
      // ZoneTopology event wiring against real ClusterManager events without
      // racing the gossip / failure-detector loops.
      const adapter = new InMemoryAdapter({
        id: 'observer',
        address: '127.0.0.1',
        port: 7100,
      });
      const config = BootstrapConfig.create({
        topology: {
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b', 'az-c'],
        },
      });
      const cm = new ClusterManager('observer', adapter, config);
      const zt = new ZoneTopology('observer', config.topology, cm);

      try {
        // Capture state-change events before we mutate.
        const transitions: Array<{ zone: string; from: string; to: string }> = [];
        zt.on('zone-state-changed', (evt) => transitions.push(evt));

        // Initially az-c is empty → 'down'. (az-a is local, always healthy.)
        expect(zt.getZoneState('az-a')).toBe('healthy');
        expect(zt.getZoneState('az-c')).toBe('down');

        // Inject two ALIVE az-c members.
        const peer1: NodeInfo = {
          id: 'peer-1',
          status: 'ALIVE',
          lastSeen: Date.now(),
          version: 1,
          zone: 'az-c',
          metadata: { zone: 'az-c' },
        };
        const peer2: NodeInfo = {
          id: 'peer-2',
          status: 'ALIVE',
          lastSeen: Date.now(),
          version: 1,
          zone: 'az-c',
          metadata: { zone: 'az-c' },
        };
        cm.membership.updateNode(peer1);
        cm.membership.updateNode(peer2);

        // ZoneTopology handles events synchronously, but allow microtask flush.
        await new Promise((r) => setImmediate(r));
        expect(zt.getZoneState('az-c')).toBe('healthy');

        // Mark both SUSPECT → 'degraded'.
        expect(cm.membership.markSuspect('peer-1')).toBe(true);
        expect(cm.membership.markSuspect('peer-2')).toBe(true);
        await new Promise((r) => setImmediate(r));
        expect(zt.getZoneState('az-c')).toBe('degraded');

        // Mark both DEAD → 'down'.
        expect(cm.membership.markDead('peer-1')).toBe(true);
        expect(cm.membership.markDead('peer-2')).toBe(true);
        await new Promise((r) => setImmediate(r));
        expect(zt.getZoneState('az-c')).toBe('down');

        // Expected transitions for az-c (the local zone az-a is always healthy
        // and seeded as 'healthy' in the constructor, so it shouldn't transition):
        //   down (initial empty) → healthy → degraded → down
        const azC = transitions.filter((t) => t.zone === 'az-c');
        expect(azC.map((t) => t.to)).toEqual(['healthy', 'degraded', 'down']);
      } finally {
        zt.dispose();
        await cm.stop().catch(() => {});
        await adapter.stop().catch(() => {});
        InMemoryAdapter.clearRegistry();
      }
    });
  });

  describe('single-AZ deployment is unchanged', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      // No topology option — legacy harness behavior.
      harness = new RaftClusterHarness(3);
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('elects a leader and converges normally', async () => {
      const leader = await harness.waitForConsensus(10_000);
      expect(leader).toBeDefined();
    });

    it('exposes no ZoneTopology on harness nodes', () => {
      for (const node of harness.nodes) {
        expect(node.zone).toBeUndefined();
        expect(node.zoneTopology).toBeUndefined();
      }
    });

    it("ClusterManager.getZone() returns 'default'", () => {
      for (const node of harness.nodes) {
        expect(node.clusterManager.getZone()).toBe('default');
      }
    });

    it('outbound NodeInfo has no zone field', () => {
      const info = harness.getNode(0).clusterManager.getLocalNodeInfo();
      expect(info.zone).toBeUndefined();
    });
  });
});
