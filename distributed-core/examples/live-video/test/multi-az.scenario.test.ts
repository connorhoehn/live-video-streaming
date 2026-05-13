/**
 * multi-az.scenario.test.ts — P6 multi-AZ validation for `live-video`.
 *
 * Class A workload (exclusive room ownership, ~5000 stats/s, hard
 * reconnect on owner failure) under a 3+3+3 topology. Drives the
 * underlying RaftClusterHarness directly to validate the multi-AZ
 * properties the example relies on: room entities propagate across all
 * zones, and a single owner-node loss leaves the cluster writable with
 * its rooms re-claimable by survivors.
 */

import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';

jest.setTimeout(30_000);

// Pump immediate gossip on every node — accelerates 9-node InMemory
// convergence the same way the topology-foundation test does.
async function pumpConvergence(harness: RaftClusterHarness, ms: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    for (const n of harness.nodes) {
      await n.clusterManager.sendImmediateGossip().catch(() => {});
    }
    const everyoneSeesEveryone = harness.nodes.every(
      (n) => n.clusterManager.getMembership().size === harness.nodes.length,
    );
    if (everyoneSeesEveryone) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('live-video multi-AZ scenarios (P6)', () => {
  describe('3+3+3: rooms registered as entities propagate to all zones', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(9, {
        topology: {
          'az-a': [0, 1, 2],
          'az-b': [3, 4, 5],
          'az-c': [6, 7, 8],
        },
        electionTimeoutMinMs: 200,
        electionTimeoutMaxMs: 400,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
      await pumpConvergence(harness, 5_000);
      await harness.waitForLeader(10_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('rooms created on the leader replicate to every zone', async () => {
      const leader = await harness.waitForLeader(5_000);

      // 10 rooms, mimicking the example's PHASE 2 distribution.
      const roomIds = Array.from({ length: 10 }, (_, i) => `room-${String(i + 1).padStart(2, '0')}`);
      for (const roomId of roomIds) {
        await leader.registry.proposeEntity(roomId, { kind: 'live-video-room' });
      }

      // Every node — across every zone — should observe every room.
      for (let i = 0; i < 9; i++) {
        for (const roomId of roomIds) {
          await harness.waitForEntity(i, roomId, 5_000);
        }
      }

      // Spot-check: a follower in az-c sees the same owner the leader does.
      const azC = harness.getNode(8);
      for (const roomId of roomIds) {
        const r = azC.registry.getEntity(roomId);
        expect(r).not.toBeNull();
        expect(r!.ownerNodeId).toBe(leader.id);
        expect(r!.metadata).toEqual({ kind: 'live-video-room' });
      }

      // Zone view sanity: the leader's zone is one of the three configured zones.
      expect(['az-a', 'az-b', 'az-c']).toContain(leader.zone);
    });
  });

  describe('kill 1 node holding rooms: cluster keeps writing; rooms re-claimable', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(9, {
        topology: {
          'az-a': [0, 1, 2],
          'az-b': [3, 4, 5],
          'az-c': [6, 7, 8],
        },
        electionTimeoutMinMs: 200,
        electionTimeoutMaxMs: 400,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
      await pumpConvergence(harness, 5_000);
      await harness.waitForLeader(10_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('survivors keep writing and re-claim rooms after owner dies', async () => {
      const leader = await harness.waitForLeader(10_000);
      // Give followers a moment to learn the leader id via heartbeats.
      await new Promise((r) => setTimeout(r, 200));

      // Victim = a follower outside the leader's zone (cross-zone failover).
      const victimIdx = harness.nodes.findIndex(
        (n) => !n.raftNode.isLeader() && n.zone !== leader.zone,
      );
      expect(victimIdx).toBeGreaterThanOrEqual(0);
      const victim = harness.getNode(victimIdx);

      // Rooms owned by the victim — propose from its own registry.
      const orphanRooms = ['lv-room-A', 'lv-room-B', 'lv-room-C', 'lv-room-D'];
      for (const roomId of orphanRooms) {
        await victim.registry.proposeEntity(roomId, {
          kind: 'live-video-room',
          owner: victim.zone,
        });
      }

      // All 9 nodes see the rooms with victim as owner.
      for (let i = 0; i < 9; i++) {
        for (const roomId of orphanRooms) {
          await harness.waitForEntity(i, roomId, 5_000);
          const rec = harness.getNode(i).registry.getEntity(roomId);
          expect(rec!.ownerNodeId).toBe(victim.id);
        }
      }

      // Kill the victim. Its rooms are orphaned in the replicated state.
      await harness.killNode(victimIdx);

      // Surviving cluster keeps a leader and continues accepting writes —
      // the "stats firehose continues for non-victim rooms" guarantee.
      const survivor = await harness.waitForLeaderExcluding([victimIdx], 10_000);
      const writeProbeId = 'post-kill-write-probe';
      await survivor.registry.proposeEntity(writeProbeId, { probe: true });
      for (let i = 0; i < 9; i++) {
        if (i === victimIdx) continue;
        await harness.waitForEntity(i, writeProbeId, 5_000);
      }

      // Survivors detect orphan rooms via getEntitiesByNode(victimId) —
      // the hook the example uses to trigger its hard-reconnect path.
      for (let i = 0; i < 9; i++) {
        if (i === victimIdx) continue;
        const ownedByVictim = harness
          .getNode(i)
          .registry.getEntitiesByNode(victim.id)
          .map((e) => e.entityId);
        for (const roomId of orphanRooms) {
          expect(ownedByVictim).toContain(roomId);
        }
      }

      // Hard-reconnect re-claim: a survivor registers replacement rooms
      // (fresh entityIds) under its own ownership.
      const reclaimer = await harness.waitForLeaderExcluding([victimIdx], 5_000);
      const reclaimedRooms = orphanRooms.map((id) => `${id}-rc`);
      for (const roomId of reclaimedRooms) {
        const rec = await reclaimer.registry.proposeEntity(roomId, {
          kind: 'live-video-room',
          owner: reclaimer.zone,
          reclaimed: true,
        });
        expect(rec.ownerNodeId).toBe(reclaimer.id);
        expect(rec.ownerNodeId).not.toBe(victim.id);
      }

      // Re-claimed ownership replicates to every survivor.
      for (let i = 0; i < 9; i++) {
        if (i === victimIdx) continue;
        for (const roomId of reclaimedRooms) {
          await harness.waitForEntity(i, roomId, 5_000);
          const r = harness.getNode(i).registry.getEntity(roomId);
          expect(r!.ownerNodeId).toBe(reclaimer.id);
        }
      }
    });
  });
});
