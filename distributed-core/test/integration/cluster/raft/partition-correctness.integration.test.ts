/**
 * partition-correctness.integration.test.ts
 *
 * Network partition correctness tests for the Raft consensus implementation.
 * Validates split-brain prevention, stale-leader isolation, and data-safety
 * guarantees under various partition scenarios.
 *
 * Partition primitives are provided by InMemoryAdapter.addPartition /
 * clearPartitions (static methods) and surfaced through the harness helpers
 * partition() / healPartitions().
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { RaftCommand } from '../../../../src/cluster/raft/types';
import type { EntityUpdate } from '../../../../src/cluster/entity/types';

jest.setTimeout(60_000);

const PARTITION_RAFT_OPTS = {
  electionTimeoutMinMs: 100,
  electionTimeoutMaxMs: 200,
  heartbeatIntervalMs: 30,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEntityCommand(
  entityId: string,
  ownerNodeId: string,
  overrides?: Partial<EntityUpdate>,
): RaftCommand {
  const update: EntityUpdate = {
    entityId,
    ownerNodeId,
    version: 0,
    timestamp: Date.now(),
    operation: 'CREATE',
    metadata: { test: true },
    ...overrides,
  };
  return { type: 'entity-update', update };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('Raft network partition correctness', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    if (harness) {
      harness.healPartitions();
      await harness.stop();
    }
  });

  // -------------------------------------------------------------------------
  // 1. No split-brain under normal operation
  // -------------------------------------------------------------------------
  it('no split-brain: only one leader at a time in a 5-node cluster', async () => {
    harness = new RaftClusterHarness(5, PARTITION_RAFT_OPTS);
    await harness.start();

    await harness.waitForLeader(10_000);

    for (let i = 0; i < 20; i++) {
      const leaderCount = harness.nodes.filter(n => n.raftNode.isLeader()).length;
      expect(leaderCount).toBeLessThanOrEqual(1);
      await sleep(50);
    }
  });

  // -------------------------------------------------------------------------
  // 2. Partitioned minority (2/5) cannot form quorum
  // -------------------------------------------------------------------------
  it('partitioned minority: 2/5 nodes cannot form quorum', async () => {
    harness = new RaftClusterHarness(5, PARTITION_RAFT_OPTS);
    await harness.start();

    const leader = await harness.waitForLeader(10_000);
    const leaderIdx = harness.nodes.indexOf(leader);

    // Pick any follower to join the leader in the isolated minority.
    const follower1Idx = harness.nodes.findIndex((_, i) => i !== leaderIdx);
    const majorityIndices = harness.nodes
      .map((_, i) => i)
      .filter(i => i !== leaderIdx && i !== follower1Idx);

    // Partition the leader + one follower away from the 3-node majority.
    harness.partition([leaderIdx, follower1Idx]);

    await sleep(1_000);

    // The isolated pair must NOT have formed a quorum (0 or 1 leader each).
    const isolatedLeaderCount = [leaderIdx, follower1Idx].filter(
      i => harness.nodes[i].raftNode.isLeader(),
    ).length;
    expect(isolatedLeaderCount).toBeLessThanOrEqual(1);

    // The 3-node majority MUST have exactly 1 leader.
    const majorityLeaderCount = majorityIndices.filter(
      i => harness.nodes[i].raftNode.isLeader(),
    ).length;
    expect(majorityLeaderCount).toBe(1);
  });

  // -------------------------------------------------------------------------
  // 3. Stale leader loses leadership after partition
  // -------------------------------------------------------------------------
  it('stale leader loses leadership and rejects proposals after partition', async () => {
    harness = new RaftClusterHarness(3, PARTITION_RAFT_OPTS);
    await harness.start();

    const leader = await harness.waitForLeader(10_000);
    const leaderIdx = harness.nodes.indexOf(leader);
    const followerIndices = harness.nodes.map((_, i) => i).filter(i => i !== leaderIdx);

    // Isolate the original leader from both followers.
    harness.partition([leaderIdx]);

    // Wait for the two remaining nodes to elect a new leader.
    const newLeaderDeadline = Date.now() + 3_000;
    let newLeaderFound = false;
    while (Date.now() < newLeaderDeadline) {
      const newLeaderCount = followerIndices.filter(
        i => harness.nodes[i].raftNode.isLeader(),
      ).length;
      if (newLeaderCount === 1) {
        newLeaderFound = true;
        break;
      }
      await sleep(50);
    }
    expect(newLeaderFound).toBe(true);

    // Attempting to propose on the isolated (stale) leader should fail:
    // either a timeout/NotLeaderError since it can't reach a majority.
    const staleProposeCmd = makeEntityCommand('stale-proposal', leader.id);
    await expect(
      leader.raftNode.propose(staleProposeCmd, 1_000),
    ).rejects.toThrow();

    // Heal and wait for convergence to a single leader across all 3.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);
    const totalLeaders = harness.nodes.filter(n => n.raftNode.isLeader()).length;
    expect(totalLeaders).toBe(1);
  });

  // -------------------------------------------------------------------------
  // 4. Data safety: minority never commits without majority
  // -------------------------------------------------------------------------
  it('data safety: minority never commits without majority acknowledgment', async () => {
    harness = new RaftClusterHarness(3, PARTITION_RAFT_OPTS);
    await harness.start();

    const leader = await harness.waitForLeader(10_000);
    const leaderIdx = harness.nodes.indexOf(leader);

    // Establish a baseline entity that all 3 nodes commit.
    await leader.registry.proposeEntity('safe-1', { round: 1 });
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'safe-1', 5_000);
    }

    // Node 2 is the minority; partition it away from nodes 0 and 1.
    const isolatedIdx = 2;
    harness.partition([isolatedIdx]);

    // Write 'safe-2' from the majority side (whichever of 0/1 is leader).
    const majorityLeader = await (async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const ml = [0, 1].find(i => harness.nodes[i].raftNode.isLeader());
        if (ml !== undefined) return harness.nodes[ml];
        await sleep(50);
      }
      throw new Error('No leader on majority side within 5000ms');
    })();

    await majorityLeader.registry.proposeEntity('safe-2', { round: 2 });

    // Verify 'safe-2' committed on both majority nodes.
    const majorityIndices = [0, 1].filter(i => i !== isolatedIdx || true).slice(0, 2);
    for (const i of majorityIndices) {
      await harness.waitForEntity(i, 'safe-2', 5_000);
    }

    // Node 2 (isolated) must NOT have 'safe-2' yet.
    const isolatedNode = harness.nodes[isolatedIdx];
    const priorEntity = isolatedNode.raftNode.getStateMachine().getEntity('safe-2');
    expect(priorEntity).toBeNull();

    // Heal and wait for full convergence.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);

    // After healing, all 3 nodes must have both entities.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'safe-1', 5_000);
      await harness.waitForEntity(i, 'safe-2', 5_000);
      expect(harness.nodes[i].raftNode.getStateMachine().getEntity('safe-1')).not.toBeNull();
      expect(harness.nodes[i].raftNode.getStateMachine().getEntity('safe-2')).not.toBeNull();
    }
  });

  // -------------------------------------------------------------------------
  // 5. Committed entries survive leader failure + partition + heal
  // -------------------------------------------------------------------------
  it('committed entries survive leader failure + partition + heal', async () => {
    harness = new RaftClusterHarness(5, PARTITION_RAFT_OPTS);
    await harness.start();

    const originalLeader = await harness.waitForLeader(10_000);
    const originalLeaderIdx = harness.nodes.indexOf(originalLeader);

    // Write 5 entities and confirm they commit on all 5 nodes.
    const firstBatch = ['survive-1', 'survive-2', 'survive-3', 'survive-4', 'survive-5'];
    for (const id of firstBatch) {
      await originalLeader.registry.proposeEntity(id, { batch: 1 });
    }
    for (const id of firstBatch) {
      for (let i = 0; i < 5; i++) {
        await harness.waitForEntity(i, id, 5_000);
      }
    }

    // Kill the leader and partition it from remaining nodes.
    await harness.killNode(originalLeaderIdx);
    harness.partition([originalLeaderIdx]);

    // Wait for a new leader among the 4 remaining nodes.
    const newLeader = await harness.waitForLeader(10_000);
    expect(newLeader.id).not.toBe(originalLeader.id);
    const newLeaderIdx = harness.nodes.indexOf(newLeader);

    // Write 3 more entities via the new leader.
    const secondBatch = ['survive-6', 'survive-7', 'survive-8'];
    for (const id of secondBatch) {
      await newLeader.registry.proposeEntity(id, { batch: 2 });
    }
    const aliveIndices = harness.nodes
      .map((_, i) => i)
      .filter(i => i !== originalLeaderIdx);
    for (const id of secondBatch) {
      for (const i of aliveIndices) {
        await harness.waitForEntity(i, id, 5_000);
      }
    }

    // Heal partition and restart the killed node.
    harness.healPartitions();
    await harness.restartNode(originalLeaderIdx);

    // Wait for all 5 nodes to have all 8 entities.
    const allEntities = [...firstBatch, ...secondBatch];
    for (const id of allEntities) {
      await harness.waitForEntity(originalLeaderIdx, id, 15_000);
    }

    // Final assertion: all 8 entities on all 5 nodes.
    for (let i = 0; i < 5; i++) {
      for (const id of allEntities) {
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(id);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(id);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 6. Consecutive partitions: majority always wins
  // -------------------------------------------------------------------------
  it('consecutive partitions: majority always wins', async () => {
    harness = new RaftClusterHarness(3, PARTITION_RAFT_OPTS);
    await harness.start();

    // --- Round 1: write before any partition ---
    const leader1 = await harness.waitForLeader(10_000);
    await leader1.registry.proposeEntity('round-1', { round: 1 });
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'round-1', 5_000);
    }

    // --- Round 2: partition node 0 from majority [1, 2] ---
    harness.partition([0]);
    const majority1Leader = await (async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const ml = [1, 2].find(i => harness.nodes[i].raftNode.isLeader());
        if (ml !== undefined) return harness.nodes[ml];
        await sleep(50);
      }
      throw new Error('No leader on [1,2] side within 5000ms');
    })();
    await majority1Leader.registry.proposeEntity('round-2', { round: 2 });
    for (const i of [1, 2]) {
      await harness.waitForEntity(i, 'round-2', 5_000);
    }

    // Heal and wait for all 3 to agree.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'round-1', 5_000);
      await harness.waitForEntity(i, 'round-2', 5_000);
    }

    // --- Round 3: partition node 1 from majority [0, 2] ---
    harness.partition([1]);
    const majority2Leader = await (async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const ml = [0, 2].find(i => harness.nodes[i].raftNode.isLeader());
        if (ml !== undefined) return harness.nodes[ml];
        await sleep(50);
      }
      throw new Error('No leader on [0,2] side within 5000ms');
    })();
    await majority2Leader.registry.proposeEntity('round-3', { round: 3 });
    for (const i of [0, 2]) {
      await harness.waitForEntity(i, 'round-3', 5_000);
    }

    // Heal and wait for all 3 to agree.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);

    // All 3 nodes must have round-1, round-2, round-3.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'round-1', 5_000);
      await harness.waitForEntity(i, 'round-2', 5_000);
      await harness.waitForEntity(i, 'round-3', 5_000);
      expect(harness.nodes[i].raftNode.getStateMachine().getEntity('round-1')).not.toBeNull();
      expect(harness.nodes[i].raftNode.getStateMachine().getEntity('round-2')).not.toBeNull();
      expect(harness.nodes[i].raftNode.getStateMachine().getEntity('round-3')).not.toBeNull();
    }
  });

  // -------------------------------------------------------------------------
  // 7. Leader election after full partition heal completes within timeout
  // -------------------------------------------------------------------------
  it('leader election after partition heal completes within timeout', async () => {
    harness = new RaftClusterHarness(3, PARTITION_RAFT_OPTS);
    await harness.start();

    await harness.waitForLeader(10_000);

    // Fully isolate all 3 nodes from each other:
    //   node 0 ↔ node 1, node 0 ↔ node 2, node 1 ↔ node 2
    harness.partition([0]);  // 0 ↔ {1,2}
    harness.partition([1]);  // 1 ↔ {2}   (0→1 already set; 1→2 added here)

    // With no majority possible, no node should be able to stay / become leader.
    await sleep(500);
    const leadersDuringPartition = harness.nodes.filter(n => n.raftNode.isLeader()).length;
    // No quorum is achievable (each node is isolated), so expect 0 leaders.
    // (Tolerate at most 0 — a term-0 incumbent may still show isLeader() briefly,
    //  but no new elections can complete without quorum.)
    expect(leadersDuringPartition).toBe(0);

    // Heal all partitions and assert a leader is elected within 3000ms.
    harness.healPartitions();
    const newLeader = await harness.waitForLeader(3_000);
    expect(newLeader).not.toBeNull();
    expect(newLeader.raftNode.isLeader()).toBe(true);
  });
});
