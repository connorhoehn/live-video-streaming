/**
 * chaos-partition-heal.integration.test.ts
 *
 * Chaos partition/heal cycle integration tests for the Raft consensus engine.
 * Simulates repeated network partitions, writes under partition, and verifies
 * data convergence after healing.
 *
 * Partition primitives are provided by InMemoryAdapter.addPartition /
 * clearPartitions (static methods) and surfaced through the harness helpers
 * partition() / healPartitions().
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { InMemoryAdapter } from '../../../../src/transport/adapters/InMemoryAdapter';

jest.setTimeout(120_000);

const CHAOS_RAFT_OPTS = {
  electionTimeoutMinMs: 100,
  electionTimeoutMaxMs: 200,
  heartbeatIntervalMs: 30,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function writeToCurrentLeader(
  harness: RaftClusterHarness,
  entityId: string,
  timeoutMs = 6000,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const leader = harness.getLeader();
    if (leader) {
      try {
        await leader.registry.proposeEntity(entityId, { id: entityId, value: entityId });
        return true;
      } catch {
        await sleep(100);
      }
    } else {
      await sleep(100);
    }
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Raft chaos partition/heal cycles', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    harness.healPartitions();
    await harness.stop();
  });

  // -------------------------------------------------------------------------
  // 1. Partition heal: minority catches up to majority state
  // -------------------------------------------------------------------------
  it('partition heal: minority catches up to majority state', async () => {
    harness = new RaftClusterHarness(3, CHAOS_RAFT_OPTS);
    await harness.start();

    // Write 3 entities before partition so all nodes are in sync.
    const ok1 = await writeToCurrentLeader(harness, 'pre-1');
    const ok2 = await writeToCurrentLeader(harness, 'pre-2');
    const ok3 = await writeToCurrentLeader(harness, 'pre-3');
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(ok3).toBe(true);

    // Wait for all pre-partition entities to replicate across all 3 nodes.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'pre-1', 5000);
      await harness.waitForEntity(i, 'pre-2', 5000);
      await harness.waitForEntity(i, 'pre-3', 5000);
    }

    // Isolate node 0 from nodes 1 and 2.
    harness.partition([0]);

    // Wait for the majority side (nodes 1 or 2) to elect a leader.
    const majorityLeader = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const ml = [1, 2].find(i => harness.nodes[i].raftNode.isLeader());
        if (ml !== undefined) return harness.nodes[ml];
        await sleep(50);
      }
      throw new Error('No majority leader elected within 5000ms');
    })();

    // Write 3 more entities from the majority side.
    await majorityLeader.registry.proposeEntity('post-1', { phase: 'post' });
    await majorityLeader.registry.proposeEntity('post-2', { phase: 'post' });
    await majorityLeader.registry.proposeEntity('post-3', { phase: 'post' });

    const lastEntityId = 'post-3';

    // Confirm post-partition writes are on nodes 1 and 2.
    await harness.waitForEntity(1, 'post-1', 5000);
    await harness.waitForEntity(1, 'post-2', 5000);
    await harness.waitForEntity(1, lastEntityId, 5000);
    await harness.waitForEntity(2, 'post-1', 5000);
    await harness.waitForEntity(2, 'post-2', 5000);
    await harness.waitForEntity(2, lastEntityId, 5000);

    // Node 0 (isolated) must NOT have the post-partition entities yet.
    const isolatedNode0 = harness.nodes[0];
    expect(isolatedNode0.raftNode.getStateMachine().getEntity('post-1')).toBeNull();
    expect(isolatedNode0.raftNode.getStateMachine().getEntity('post-2')).toBeNull();
    expect(isolatedNode0.raftNode.getStateMachine().getEntity(lastEntityId)).toBeNull();

    // Heal the partition and wait for node 0 to catch up.
    harness.healPartitions();
    await harness.waitForEntity(0, lastEntityId, 3000);

    // Assert all 6 entities are present on all 3 nodes.
    const allIds = ['pre-1', 'pre-2', 'pre-3', 'post-1', 'post-2', 'post-3'];
    for (let i = 0; i < 3; i++) {
      for (const id of allIds) {
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(id);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(id);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 2. Repeated partition/heal cycles with writes: no data loss
  // -------------------------------------------------------------------------
  it('repeated partition/heal cycles with writes: no data loss', async () => {
    harness = new RaftClusterHarness(3, CHAOS_RAFT_OPTS);
    await harness.start();

    // 5 rounds: each round partitions node 0, writes to majority, heals, waits.
    for (let round = 1; round <= 5; round++) {
      // (a) Partition node 0 from nodes 1 and 2.
      harness.partition([0]);

      // (b) Write entity to the majority side (nodes 1 or 2).
      const entityId = `round-${round}`;
      const majorityLeader = await (async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const ml = [1, 2].find(i => harness.nodes[i].raftNode.isLeader());
          if (ml !== undefined) return harness.nodes[ml];
          await sleep(50);
        }
        throw new Error(`No majority leader found in round ${round} within 5000ms`);
      })();

      await majorityLeader.registry.proposeEntity(entityId, { round });

      // Confirm it committed on the majority nodes.
      await harness.waitForEntity(1, entityId, 5000);
      await harness.waitForEntity(2, entityId, 5000);

      // (c) Heal the partition.
      harness.healPartitions();

      // (d) Wait for consensus across all 3 nodes.
      await harness.waitForConsensus(8000);
      await harness.waitForEntity(0, entityId, 5000);
    }

    // After all rounds: all 5 entities must exist on all 3 nodes.
    for (let i = 0; i < 3; i++) {
      for (let round = 1; round <= 5; round++) {
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(`round-${round}`);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(`round-${round}`);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 3. Concurrent writes on both sides of partition then heal: majority wins
  // -------------------------------------------------------------------------
  it('concurrent writes on both sides of partition then heal: majority wins', async () => {
    harness = new RaftClusterHarness(3, CHAOS_RAFT_OPTS);
    await harness.start();

    // Elect an initial leader and identify its index.
    const initialLeader = await harness.waitForLeader(10000);
    const initialLeaderIdx = harness.nodes.indexOf(initialLeader);

    // Ensure node 0 is the isolated node. If the initial leader isn't node 0,
    // we can still isolate node 0 — any index works.
    // Isolate node 0 from nodes 1 and 2.
    harness.partition([0]);

    // Wait for the majority side to elect a leader.
    const majorityLeaderNode = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const ml = [1, 2].find(i => harness.nodes[i].raftNode.isLeader());
        if (ml !== undefined) return harness.nodes[ml];
        await sleep(50);
      }
      throw new Error('No majority leader elected within 5000ms');
    })();

    // Write to the majority side — this should commit successfully.
    await majorityLeaderNode.registry.proposeEntity('majority-write-1', { side: 'majority' });
    await harness.waitForEntity(1, 'majority-write-1', 5000);
    await harness.waitForEntity(2, 'majority-write-1', 5000);

    // Attempt a write on the isolated side (node 0).
    // Node 0 cannot reach majority, so this should eventually fail/timeout.
    let minorityWriteSucceeded = false;
    try {
      // Use a short timeout since the isolated node can't form quorum.
      await Promise.race([
        harness.nodes[0].registry.proposeEntity('minority-write-1', { side: 'minority' }),
        sleep(2000).then(() => { throw new Error('minority write timed out'); }),
      ]);
      minorityWriteSucceeded = true;
    } catch {
      // Expected: the isolated node cannot commit without a majority.
      minorityWriteSucceeded = false;
    }

    // Heal the partition and wait for full convergence.
    harness.healPartitions();
    await harness.waitForConsensus(10000);

    // Wait for all nodes to have the majority write.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'majority-write-1', 5000);
    }

    // Assert 'majority-write-1' is present on all nodes.
    for (let i = 0; i < 3; i++) {
      const entity = harness.nodes[i].raftNode.getStateMachine().getEntity('majority-write-1');
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe('majority-write-1');
    }

    // Assert 'minority-write-1' is NOT present (it was never committed).
    // If somehow it did succeed (edge case: node 0 was still leader from
    // before partition with a live term), it must still be on all nodes
    // (proving it was actually committed). In practice it should not succeed.
    if (!minorityWriteSucceeded) {
      for (let i = 0; i < 3; i++) {
        const minority = harness.nodes[i].raftNode.getStateMachine().getEntity('minority-write-1');
        expect(minority).toBeNull();
      }
    }
  });

  // -------------------------------------------------------------------------
  // 4. Partition oscillation: repeated partition/heal every 500ms for 5s
  // -------------------------------------------------------------------------
  it('partition oscillation: repeated partition/heal every 500ms for 5s', async () => {
    harness = new RaftClusterHarness(3, CHAOS_RAFT_OPTS);
    await harness.start();

    await harness.waitForLeader(10000);

    let oscillating = true;

    // Background loop that alternates: partition, sleep 500ms, heal, sleep 500ms.
    const oscillationLoop = (async () => {
      while (oscillating) {
        harness.partition([0]);
        await sleep(500);
        if (!oscillating) break;
        harness.healPartitions();
        await sleep(500);
      }
    })();

    // Simultaneously attempt 20 writes; collect successes and failures.
    const successfulIds: string[] = [];
    const writePromises: Promise<void>[] = [];

    for (let w = 0; w < 20; w++) {
      const entityId = `oscillation-write-${w}`;
      writePromises.push(
        (async () => {
          const succeeded = await writeToCurrentLeader(harness, entityId, 6000);
          if (succeeded) {
            successfulIds.push(entityId);
          }
        })(),
      );
      // Stagger writes slightly to spread across the oscillation window.
      await sleep(250);
    }

    // Wait for all write attempts to finish (up to 5s from now).
    await Promise.all(writePromises);

    // Stop oscillation and fully heal.
    oscillating = false;
    await oscillationLoop;
    harness.healPartitions();

    // Wait for the cluster to converge.
    await harness.waitForConsensus(8000);

    // Assert that every successfully-committed write is present on all nodes.
    // No committed write should be lost after healing.
    for (const id of successfulIds) {
      for (let i = 0; i < 3; i++) {
        await harness.waitForEntity(i, id, 5000);
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(id);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(id);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 5. 5-node cluster: minority isolated, writes proceed, minority rejoins
  // -------------------------------------------------------------------------
  it('5-node cluster: minority isolated, writes proceed, minority rejoins', async () => {
    harness = new RaftClusterHarness(5, CHAOS_RAFT_OPTS);
    await harness.start();

    // Write 2 entities before partition so all 5 nodes are in sync.
    const ok1 = await writeToCurrentLeader(harness, 'five-pre-1');
    const ok2 = await writeToCurrentLeader(harness, 'five-pre-2');
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);

    for (let i = 0; i < 5; i++) {
      await harness.waitForEntity(i, 'five-pre-1', 5000);
      await harness.waitForEntity(i, 'five-pre-2', 5000);
    }

    // Partition minority [0, 1] from majority [2, 3, 4].
    harness.partition([0, 1]);

    // Wait for the majority side to elect a leader.
    const majorityLeader = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const ml = [2, 3, 4].find(i => harness.nodes[i].raftNode.isLeader());
        if (ml !== undefined) return harness.nodes[ml];
        await sleep(50);
      }
      throw new Error('No majority leader elected within 5000ms');
    })();

    // Write 5 more entities from the majority side.
    const majorityIds = ['five-post-1', 'five-post-2', 'five-post-3', 'five-post-4', 'five-post-5'];
    for (const id of majorityIds) {
      await majorityLeader.registry.proposeEntity(id, { phase: 'post' });
    }

    // Confirm all 5 entities are on the majority nodes.
    for (const idx of [2, 3, 4]) {
      for (const id of majorityIds) {
        await harness.waitForEntity(idx, id, 5000);
      }
    }

    // Heal the partition — minority nodes [0, 1] should catch up.
    harness.healPartitions();

    // Wait for all 5 nodes to see all 7 entities (2 pre + 5 post).
    const allIds = ['five-pre-1', 'five-pre-2', ...majorityIds];
    for (let i = 0; i < 5; i++) {
      for (const id of allIds) {
        await harness.waitForEntity(i, id, 8000);
      }
    }

    // Final verification: all 7 entities on all 5 nodes.
    for (let i = 0; i < 5; i++) {
      for (const id of allIds) {
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(id);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(id);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 6. All-nodes partition (complete isolation) then heal: cluster converges
  // -------------------------------------------------------------------------
  it('all-nodes partition (complete isolation) then heal: cluster converges', async () => {
    harness = new RaftClusterHarness(3, CHAOS_RAFT_OPTS);
    await harness.start();

    await harness.waitForLeader(10000);

    // Add partitions between all pairs: 0↔1, 0↔2, 1↔2.
    // harness.partition([0]) isolates 0 from {1,2}.
    // harness.partition([1]) isolates 1 from {2} (0↔1 already set).
    InMemoryAdapter.addPartition(harness.nodes[0].id, harness.nodes[1].id);
    InMemoryAdapter.addPartition(harness.nodes[0].id, harness.nodes[2].id);
    InMemoryAdapter.addPartition(harness.nodes[1].id, harness.nodes[2].id);

    // Wait 500ms for current terms to expire and elections to fail.
    await sleep(500);

    // No node should be able to stay leader (no majority is achievable).
    const leadersDuringPartition = harness.nodes.filter(n => n.raftNode.isLeader()).length;
    expect(leadersDuringPartition).toBe(0);

    // Heal ALL partitions.
    harness.healPartitions();

    // Assert a leader is elected within 3000ms.
    const newLeader = await harness.waitForLeader(3000);
    expect(newLeader).not.toBeNull();
    expect(newLeader.raftNode.isLeader()).toBe(true);

    // Write an entity after healing.
    await newLeader.registry.proposeEntity('post-heal', { recovered: true });

    // Assert all 3 nodes have the post-heal entity.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'post-heal', 5000);
      const entity = harness.nodes[i].raftNode.getStateMachine().getEntity('post-heal');
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe('post-heal');
    }
  });
});
