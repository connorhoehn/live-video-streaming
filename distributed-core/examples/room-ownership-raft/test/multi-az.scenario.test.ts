/**
 * multi-az.scenario.test.ts — P6 multi-AZ scenario test for the
 * Raft-backed `room-ownership-raft` example.
 *
 * Class B workload: strong-consistency room ownership via Raft.
 *
 * Layout: 5-node 2+2+1 (the canonical Raft multi-AZ layout from
 * docs/specs/multi-az/01-use-cases.md). Quorum = 3, so the cluster
 * tolerates loss of any single AZ.
 *
 * Run:
 *   npx jest --config jest.integration.config.js \
 *     --testPathPattern='room-ownership-raft/test/multi-az.scenario' \
 *     --forceExit --testTimeout=30000
 */

import {
  RaftClusterHarness,
  RaftTestNode,
} from '../../../test/harnesses/raft-cluster-harness';

jest.setTimeout(30_000);

const ROOMS = ['room-alpha', 'room-beta', 'room-gamma', 'room-delta'];

/** Pick any node in the given zone other than `excludeNodeId`. */
function pickNodeInZone(
  leader: RaftTestNode,
  zone: string,
  excludeNodeId?: string,
): string {
  const ids = leader.zoneTopology!.getNodesInZone(zone);
  const candidate = ids.find((id) => id !== excludeNodeId);
  if (!candidate) {
    throw new Error(`no candidate node in zone ${zone} (exclude=${excludeNodeId})`);
  }
  return candidate;
}

describe('room-ownership-raft (multi-AZ P6)', () => {
  describe('5-node 2+2+1: room ownership entities propagate via Raft to all zones', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(5, {
        topology: {
          'az-a': [0, 1],
          'az-b': [2, 3],
          'az-c': [4],
        },
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('propagates room assignments to every node across all 3 zones', async () => {
      const leader = await harness.waitForLeader(10_000);

      for (const roomId of ROOMS) {
        await leader.registry.proposeEntity(roomId, {
          type: 'room',
          assignedTo: leader.id,
        });
      }

      // Wait until every running node's state machine has applied each entity.
      const deadline = Date.now() + 5_000;
      let allConverged = false;
      while (Date.now() < deadline) {
        allConverged = harness.nodes.every((n) =>
          n.raftNode.isRunning() &&
          ROOMS.every((rid) => n.raftNode.getStateMachine().getEntity(rid) !== null),
        );
        if (allConverged) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(allConverged).toBe(true);

      // Verify replication crosses every zone (az-a, az-b, az-c).
      const seenZones = new Set<string>();
      for (const node of harness.nodes) {
        for (const roomId of ROOMS) {
          const e = node.raftNode.getStateMachine().getEntity(roomId);
          expect(e).not.toBeNull();
          expect(e!.metadata?.type).toBe('room');
        }
        if (node.zone) seenZones.add(node.zone);
      }
      expect(seenZones).toEqual(new Set(['az-a', 'az-b', 'az-c']));
    });
  });

  describe('transferToZone (P3b): room ownership can be transferred to a node in a specific AZ', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(5, {
        topology: {
          'az-a': [0, 1],
          'az-b': [2, 3],
          'az-c': [4],
        },
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('moves an entity to a node in a target AZ via the zone-aware registry', async () => {
      const leader = await harness.waitForLeader(10_000);
      const roomId = 'room-transfer';

      await leader.registry.proposeEntity(roomId, { type: 'room' });

      // Choose a target zone different from the leader's zone, then pick
      // a concrete node in that zone via the leader's wired ZoneTopology.
      // (Pending P3 ships `registry.transferToZone(entityId, zone)`; until
      // then, transferEntity + ZoneTopology.getNodesInZone is the
      // documented composition path — see 01-use-cases.md §"Class C".)
      const allZones = leader.zoneTopology!.getAllZones();
      const targetZone = allZones.find((z) => z !== leader.zone)!;
      const targetNodeId = pickNodeInZone(leader, targetZone, leader.id);

      await leader.registry.transferEntity(roomId, targetNodeId);

      // Wait for transfer to apply on every running node.
      const deadline = Date.now() + 5_000;
      let converged = false;
      while (Date.now() < deadline) {
        converged = harness.nodes.every((n) => {
          const e = n.raftNode.getStateMachine().getEntity(roomId);
          return e !== null && e.ownerNodeId === targetNodeId;
        });
        if (converged) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(converged).toBe(true);

      // The new owner is in the requested target AZ.
      expect(leader.zoneTopology!.getZoneFor(targetNodeId)).toBe(targetZone);
    });
  });

  describe('partition az-c (1-node minority): majority continues, minority stalls', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(5, {
        topology: {
          'az-a': [0, 1],
          'az-b': [2, 3],
          'az-c': [4],
        },
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('majority of 4 keeps writing; az-c minority cannot make progress', async () => {
      // Ensure first leader exists, then isolate az-c (index 4).
      await harness.waitForLeader(10_000);
      harness.partition([4]);

      // If the minority happened to host the leader, wait for a new leader
      // to emerge in the majority partition.
      const majorityLeader = await harness.waitForLeaderExcluding([4], 10_000);
      expect(majorityLeader.zone).not.toBe('az-c');

      // Majority write succeeds.
      const majorityRoom = 'room-majority';
      await majorityLeader.registry.proposeEntity(majorityRoom, { type: 'room' });

      // Wait for majority replication (4 nodes outside az-c).
      const majorityIndices = [0, 1, 2, 3];
      const majorityDeadline = Date.now() + 5_000;
      let majorityOk = false;
      while (Date.now() < majorityDeadline) {
        majorityOk = majorityIndices.every((i) =>
          harness.nodes[i].raftNode.getStateMachine().getEntity(majorityRoom) !== null,
        );
        if (majorityOk) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(majorityOk).toBe(true);

      // The az-c minority node cannot see the new entry while partitioned.
      const minorityNode = harness.getNode(4);
      expect(minorityNode.raftNode.getStateMachine().getEntity(majorityRoom)).toBeNull();
      expect(minorityNode.raftNode.isLeader()).toBe(false);

      // Heal the partition; the minority catches up via Raft log replication.
      harness.healPartitions();
      const healDeadline = Date.now() + 7_000;
      let caughtUp = false;
      while (Date.now() < healDeadline) {
        caughtUp = minorityNode.raftNode.getStateMachine().getEntity(majorityRoom) !== null;
        if (caughtUp) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(caughtUp).toBe(true);
    });
  });
});
