/**
 * leader-failover.integration.test.ts
 *
 * Raft leader failover integration tests using the RaftClusterHarness.
 * Validates that committed writes survive leader failure, new leaders accept
 * writes, restarted nodes catch up, multiple failovers preserve state, and
 * writes during elections are correctly rejected.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { EntityUpdate } from '../../../../src/cluster/entity/types';
import type { RaftCommand } from '../../../../src/cluster/raft/types';
import { NotLeaderError } from '../../../../src/cluster/raft/errors';

jest.setTimeout(30000);
jest.retryTimes(2, { logErrorsBeforeRetry: true });

/**
 * Propose a command on a leader, retrying if leadership is lost due to
 * election churn after a recent failover. Returns when committed.
 */
async function proposeWithRetry(
  harness: RaftClusterHarness,
  command: RaftCommand,
  maxRetries = 10,
): Promise<void> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    // Wait for a leader (faster than consensus — we just need someone to try).
    const leader = await harness.waitForLeader(10000);
    try {
      await leader.raftNode.propose(command, 3000);
      return;
    } catch (err) {
      // Leadership lost or timeout — wait for stability then retry.
      if (attempt === maxRetries - 1) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

/** Helper: build an entity-update RaftCommand with sensible defaults. */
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
    metadata: { key: 'value' },
    ...overrides,
  };
  return { type: 'entity-update', update };
}

describe('Raft leader failover', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  // ---------------------------------------------------------------------------
  // 1. Committed writes survive leader failure
  // ---------------------------------------------------------------------------
  it('committed writes survive leader failure', async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();

    const leader = await harness.waitForLeader(10000);
    const leaderIndex = harness.nodes.indexOf(leader);

    // Write an entity via the leader.
    const command = makeEntityCommand('failover-entity-1', leader.id);
    await leader.raftNode.propose(command);

    // Wait for the entity to replicate to all followers.
    const followerIndices = harness.nodes
      .map((_, i) => i)
      .filter((i) => i !== leaderIndex);

    for (const fi of followerIndices) {
      await harness.waitForEntity(fi, 'failover-entity-1', 5000);
    }

    // Kill the leader.
    await harness.killNode(leaderIndex);

    // Verify the entity is still present on surviving nodes.
    for (const fi of followerIndices) {
      const entity = harness.nodes[fi].raftNode
        .getStateMachine()
        .getEntity('failover-entity-1');
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe('failover-entity-1');
    }
  });

  // ---------------------------------------------------------------------------
  // 2. New leader accepts writes after failover
  // ---------------------------------------------------------------------------
  it('new leader accepts writes after failover', async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();

    const oldLeader = await harness.waitForLeader(10000);
    const oldLeaderIndex = harness.nodes.indexOf(oldLeader);

    // Kill the old leader.
    await harness.killNode(oldLeaderIndex);

    // Wait for a new stable leader and propose (with retry for election churn).
    const command = makeEntityCommand('failover-entity-2', 'any');
    await proposeWithRetry(harness, command);

    // Verify the entity committed and replicated to at least one surviving node.
    const survivingFollowerIndex = harness.nodes.findIndex(
      (_, i) => i !== oldLeaderIndex,
    );
    expect(survivingFollowerIndex).toBeGreaterThanOrEqual(0);

    await harness.waitForEntity(survivingFollowerIndex, 'failover-entity-2', 5000);

    const entity = harness.nodes[survivingFollowerIndex].raftNode
      .getStateMachine()
      .getEntity('failover-entity-2');
    expect(entity).not.toBeNull();
    expect(entity!.entityId).toBe('failover-entity-2');
  });

  // ---------------------------------------------------------------------------
  // 3. Restarted old leader catches up
  // ---------------------------------------------------------------------------
  it('restarted old leader catches up with writes made during its downtime', async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();

    const oldLeader = await harness.waitForLeader(10000);
    const oldLeaderIndex = harness.nodes.indexOf(oldLeader);

    // Write an entity before failover.
    const cmd1 = makeEntityCommand('pre-failover-entity', oldLeader.id);
    await oldLeader.raftNode.propose(cmd1);

    // Wait for replication to followers.
    const followerIndices = harness.nodes
      .map((_, i) => i)
      .filter((i) => i !== oldLeaderIndex);
    for (const fi of followerIndices) {
      await harness.waitForEntity(fi, 'pre-failover-entity', 5000);
    }

    // Kill the old leader.
    await harness.killNode(oldLeaderIndex);

    // Write a new entity during the old leader's downtime (with retry for election churn).
    const cmd2 = makeEntityCommand('during-downtime-entity', 'any');
    await proposeWithRetry(harness, cmd2);

    // Restart the old leader.
    await harness.restartNode(oldLeaderIndex);

    // Wait for the old leader to catch up — it should have both entities.
    await harness.waitForEntity(oldLeaderIndex, 'pre-failover-entity', 10000);
    await harness.waitForEntity(oldLeaderIndex, 'during-downtime-entity', 10000);

    const preEntity = harness.nodes[oldLeaderIndex].raftNode
      .getStateMachine()
      .getEntity('pre-failover-entity');
    const downtimeEntity = harness.nodes[oldLeaderIndex].raftNode
      .getStateMachine()
      .getEntity('during-downtime-entity');

    expect(preEntity).not.toBeNull();
    expect(preEntity!.entityId).toBe('pre-failover-entity');
    expect(downtimeEntity).not.toBeNull();
    expect(downtimeEntity!.entityId).toBe('during-downtime-entity');

    // Verify the old leader is now a follower (not still claiming leadership).
    expect(harness.nodes[oldLeaderIndex].raftNode.getRole()).toBe('follower');
  });

  // ---------------------------------------------------------------------------
  // 4. Multiple failovers
  // ---------------------------------------------------------------------------
  it('multiple failovers preserve all committed entities', async () => {
    // Use a 5-node cluster so we can survive 2 leader failures.
    // Slightly higher election timeouts reduce churn during multi-failover.
    harness = new RaftClusterHarness(5, {
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
    });
    await harness.start();

    // --- First leader: write entity A ---
    const leader1 = await harness.waitForLeader(10000);
    const leader1Index = harness.nodes.indexOf(leader1);

    const cmdA = makeEntityCommand('entity-A', leader1.id);
    await leader1.raftNode.propose(cmdA);

    // Wait for replication of entity A to at least one other node.
    const otherIndices1 = harness.nodes
      .map((_, i) => i)
      .filter((i) => i !== leader1Index);
    for (const fi of otherIndices1) {
      await harness.waitForEntity(fi, 'entity-A', 5000);
    }

    // Kill the first leader.
    await harness.killNode(leader1Index);

    // --- Second leader: write entity B (with retry for election churn) ---
    const cmdB = makeEntityCommand('entity-B', 'any');
    await proposeWithRetry(harness, cmdB);

    const leader2 = harness.getLeader()!;
    const leader2Index = harness.nodes.indexOf(leader2);

    // Wait for replication of entity B.
    const otherIndices2 = harness.nodes
      .map((_, i) => i)
      .filter((i) => i !== leader1Index && i !== leader2Index);
    for (const fi of otherIndices2) {
      await harness.waitForEntity(fi, 'entity-B', 5000);
    }

    // Kill the second leader.
    await harness.killNode(leader2Index);

    // --- Third leader: verify both entities are present ---
    // After two failovers, election churn can take longer to settle.
    const leader3 = await harness.waitForLeader(15000);
    expect(leader3.id).not.toBe(leader1.id);
    expect(leader3.id).not.toBe(leader2.id);

    const entityA = leader3.raftNode.getStateMachine().getEntity('entity-A');
    const entityB = leader3.raftNode.getStateMachine().getEntity('entity-B');

    expect(entityA).not.toBeNull();
    expect(entityA!.entityId).toBe('entity-A');
    expect(entityB).not.toBeNull();
    expect(entityB!.entityId).toBe('entity-B');

    // Also verify on the other surviving nodes.
    const survivingIndices = harness.nodes
      .map((_, i) => i)
      .filter((i) => i !== leader1Index && i !== leader2Index);

    for (const si of survivingIndices) {
      const a = harness.nodes[si].raftNode.getStateMachine().getEntity('entity-A');
      const b = harness.nodes[si].raftNode.getStateMachine().getEntity('entity-B');
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Writes during election are rejected
  // ---------------------------------------------------------------------------
  it('writes during election are rejected with NotLeaderError', async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();

    const leader = await harness.waitForLeader(10000);
    const leaderIndex = harness.nodes.indexOf(leader);

    // Pick a follower to attempt a write on.
    const followerIndex = harness.nodes.findIndex(
      (_, i) => i !== leaderIndex,
    );
    const follower = harness.nodes[followerIndex];

    // Kill the leader to trigger an election.
    await harness.killNode(leaderIndex);

    // Immediately try to propose on the follower before election completes.
    // The follower is not the leader, so this should be rejected.
    const command = makeEntityCommand('should-fail', follower.id);

    await expect(
      follower.raftNode.propose(command),
    ).rejects.toThrow(NotLeaderError);
  });
});
