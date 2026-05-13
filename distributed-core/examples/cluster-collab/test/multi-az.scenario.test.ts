/**
 * multi-az.scenario.test.ts — P6 multi-AZ scenario for `cluster-collab`.
 *
 * Class A workload (eventual consistency, distributed counters) under a
 * 3+3+3 layout. We don't boot the full CollabNode here — instead we drive
 * `RaftClusterHarness` directly and treat each registry entity as a
 * "counter ownership record" the way CollabNode would.
 *
 * Scenarios:
 *   1. 3+3+3 cluster: counters propagate to all 9 nodes across zones.
 *   2. Killing all 3 nodes in one AZ: surviving 6 nodes continue accepting writes.
 *   3. After AZ recovery: cluster reaches consensus across all 9 nodes again.
 *
 * Related:
 *   - docs/specs/multi-az/01-use-cases.md (Class A: ~50 updates/s, ~500ms failover)
 *   - docs/specs/multi-az/phases/P6-app-validation.md (cluster-collab scenario)
 *   - test/integration/cluster/topology/topology-foundation.integration.test.ts (template)
 */

import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';

jest.setTimeout(60_000);

describe('cluster-collab multi-AZ scenario (P6)', () => {
  describe('3+3+3 cluster: counters propagate to all 9 nodes across zones', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(9, {
        topology: {
          'az-a': [0, 1, 2],
          'az-b': [3, 4, 5],
          'az-c': [6, 7, 8],
        },
        // 9-node InMemory cluster needs slightly relaxed timing.
        electionTimeoutMinMs: 200,
        electionTimeoutMaxMs: 400,
        heartbeatIntervalMs: 50,
      });
      await harness.start();
      await harness.waitForLeader(15_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('propagates counter ownership records to every node across all 3 zones', async () => {
      // Each "counter" is a Raft entity. We propose through the leader (the
      // only node that can accept proposals); the resulting state machine
      // entries are then replicated via the Raft log to every node.
      const leader = harness.getLeader()!;
      const counters = ['counter-az-a', 'counter-az-b', 'counter-az-c'];

      for (const counterId of counters) {
        await leader.registry.proposeEntity(counterId, {
          kind: 'counter',
          ownerZone: leader.zone,
          count: 0,
        });
      }

      // Each entity must converge on every node — propagation is via Raft log.
      for (let nodeIdx = 0; nodeIdx < 9; nodeIdx++) {
        for (const counterId of counters) {
          await harness.waitForEntity(nodeIdx, counterId, 5000);
        }
      }

      // Sanity: ownership matches the leader (the proposing node), and the
      // record is consistent across all 9 nodes.
      for (const counterId of counters) {
        for (let nodeIdx = 0; nodeIdx < 9; nodeIdx++) {
          const record = harness.nodes[nodeIdx].registry.getEntity(counterId);
          expect(record).not.toBeNull();
          expect(record!.ownerNodeId).toBe(leader.id);
        }
      }
    });
  });

  describe('killing all 3 nodes in one AZ: surviving 6 nodes continue accepting writes', () => {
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
      await harness.waitForLeader(15_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('keeps writing on the 6 surviving nodes after losing all of az-c', async () => {
      // Seed entities through the leader before the kill so we have prior state.
      const initialLeader = harness.getLeader()!;
      await initialLeader.registry.proposeEntity('precount-az-a', { count: 1 });
      await initialLeader.registry.proposeEntity('precount-az-b', { count: 1 });
      await initialLeader.registry.proposeEntity('precount-az-c', { count: 1 });
      for (let i = 0; i < 9; i++) {
        await harness.waitForEntity(i, 'precount-az-c', 5000);
      }

      // Kill all of az-c. With 6 of 9 nodes alive (>= majority), the
      // surviving nodes still form a quorum and must elect a leader if
      // the previous leader was in az-c.
      await harness.killNode(6);
      await harness.killNode(7);
      await harness.killNode(8);

      // Wait for a leader among the surviving 6.
      const leader = await harness.waitForLeaderExcluding([6, 7, 8], 15_000);
      expect([0, 1, 2, 3, 4, 5]).toContain(harness.nodes.indexOf(leader));
      expect(['az-a', 'az-b']).toContain(leader.zone);

      // Surviving leader accepts new writes.
      await leader.registry.proposeEntity('post-kill-counter-1', { count: 0 });
      await leader.registry.proposeEntity('post-kill-counter-2', { count: 0 });

      // Both new entities must propagate to all 6 survivors.
      for (const idx of [0, 1, 2, 3, 4, 5]) {
        await harness.waitForEntity(idx, 'post-kill-counter-1', 5000);
        await harness.waitForEntity(idx, 'post-kill-counter-2', 5000);
      }

      // Pre-kill state is still readable on the survivors (no data loss
      // for committed entries — Raft majority preserved).
      for (const idx of [0, 1, 2, 3, 4, 5]) {
        expect(harness.nodes[idx].registry.getEntity('precount-az-a')).not.toBeNull();
        expect(harness.nodes[idx].registry.getEntity('precount-az-b')).not.toBeNull();
        expect(harness.nodes[idx].registry.getEntity('precount-az-c')).not.toBeNull();
      }
    });
  });

  describe('after AZ recovery: cluster reaches consensus across all 9 nodes', () => {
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
      await harness.waitForLeader(15_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('catches az-c back up to the cluster log after restart', async () => {
      // Kill az-c, write while it is dead, then bring it back.
      await harness.killNode(6);
      await harness.killNode(7);
      await harness.killNode(8);
      const leader = await harness.waitForLeaderExcluding([6, 7, 8], 15_000);

      await leader.registry.proposeEntity('written-while-az-c-dead', {
        count: 42,
      });
      for (const idx of [0, 1, 2, 3, 4, 5]) {
        await harness.waitForEntity(idx, 'written-while-az-c-dead', 5000);
      }

      // Restart az-c — followers should catch up via Raft log replication.
      await harness.restartNode(6);
      await harness.restartNode(7);
      await harness.restartNode(8);

      for (const idx of [6, 7, 8]) {
        await harness.waitForEntity(idx, 'written-while-az-c-dead', 10_000);
      }

      // All 9 nodes now agree the entity exists.
      for (let i = 0; i < 9; i++) {
        const record = harness.nodes[i].registry.getEntity('written-while-az-c-dead');
        expect(record).not.toBeNull();
      }
    });
  });
});
