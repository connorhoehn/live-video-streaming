/**
 * partition-basic.integration.test.ts
 *
 * Validates network partition simulation using the InMemoryAdapter partition
 * primitives exposed through RaftClusterHarness. Tests cover minority/majority
 * partition behaviour, leader isolation, heal-triggered re-election, and
 * write survival across partitions.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { RaftCommand } from '../../../../src/cluster/raft/types';
import type { EntityUpdate } from '../../../../src/cluster/entity/types';

jest.setTimeout(30_000);

/** Build an entity-update RaftCommand. */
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

/** Propose a command, retrying on leadership loss. */
async function proposeWithRetry(
  harness: RaftClusterHarness,
  command: RaftCommand,
  maxRetries = 10,
): Promise<void> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const leader = await harness.waitForLeader(10_000);
    try {
      await leader.raftNode.propose(command, 3_000);
      return;
    } catch {
      if (attempt === maxRetries - 1) throw new Error('proposeWithRetry exhausted retries');
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Raft network partition (basic)', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  // ---------------------------------------------------------------------------
  // 1. Minority partition cannot elect a leader
  // ---------------------------------------------------------------------------
  it('minority partition cannot elect a leader', async () => {
    harness = new RaftClusterHarness(5, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    // Ensure initial leader exists.
    await harness.waitForLeader(10_000);

    // Partition: nodes [0,1] vs [2,3,4].
    harness.partition([0, 1]);

    // Wait long enough for election timeouts to fire.
    await sleep(2_000);

    // The 2-node minority cannot form a majority (need 3 of 5).
    const minorityLeader = [0, 1].find((i) => harness.getNode(i).raftNode.isLeader());
    expect(minorityLeader).toBeUndefined();

    // The 3-node majority must still have a leader.
    const majorityLeader = [2, 3, 4].find((i) => harness.getNode(i).raftNode.isLeader());
    expect(majorityLeader).toBeDefined();
  });

  // ---------------------------------------------------------------------------
  // 2. Majority partition retains leader and accepts writes
  // ---------------------------------------------------------------------------
  it('majority partition retains leader and accepts writes', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const initialLeader = await harness.waitForLeader(10_000);
    const leaderIndex = harness.nodes.indexOf(initialLeader);

    // Partition the current leader away from the two followers.
    harness.partition([leaderIndex]);

    // The two followers form a majority (2 of 3) and should elect a new leader.
    const newLeader = await harness.waitForLeaderExcluding([leaderIndex], 10_000);
    const newLeaderIndex = harness.nodes.indexOf(newLeader);
    expect(newLeaderIndex).not.toBe(leaderIndex);

    // Write an entity to the new leader.
    const cmd = makeEntityCommand('partition-entity-1', newLeader.id);
    await newLeader.raftNode.propose(cmd, 5_000);

    // Entity must be visible on both majority nodes.
    const majorityIndices = [0, 1, 2].filter((i) => i !== leaderIndex);
    for (const mi of majorityIndices) {
      await harness.waitForEntity(mi, 'partition-entity-1', 5_000);
    }

    // Heal the partition and wait for full convergence.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);

    // All 3 nodes must have the entity after heal.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'partition-entity-1', 8_000);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Isolated leader stops accepting new writes
  // ---------------------------------------------------------------------------
  it('isolated leader stops accepting new writes', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const leader = await harness.waitForLeader(10_000);
    const leaderIndex = harness.nodes.indexOf(leader);
    const followerIndices = [0, 1, 2].filter((i) => i !== leaderIndex);

    // Partition the leader from both followers.
    harness.partition([leaderIndex]);

    // Allow time for the leader to lose quorum awareness.
    await sleep(500);

    // Proposing to the isolated leader should time out (no quorum for commit).
    const cmd = makeEntityCommand('isolated-write', leader.id);
    await expect(
      leader.raftNode.propose(cmd, 3_000),
    ).rejects.toThrow();

    // Followers must not have the entity.
    for (const fi of followerIndices) {
      const entity = harness.nodes[fi].raftNode
        .getStateMachine()
        .getEntity('isolated-write');
      expect(entity).toBeNull();
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Partition heal triggers re-election if needed
  // ---------------------------------------------------------------------------
  it('partition heal triggers re-election if needed', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    const oldLeader = await harness.waitForLeader(10_000);
    const oldLeaderIndex = harness.nodes.indexOf(oldLeader);

    // Partition the leader away — followers elect a new leader.
    harness.partition([oldLeaderIndex]);
    const newLeader = await harness.waitForLeaderExcluding([oldLeaderIndex], 10_000);
    const newLeaderIndex = harness.nodes.indexOf(newLeader);
    expect(newLeaderIndex).not.toBe(oldLeaderIndex);

    // Heal and wait for the whole cluster to converge on a single leader.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);

    // Write an entity and verify all 3 nodes eventually have it.
    const leader = harness.getLeader()!;
    const cmd = makeEntityCommand('post-heal-entity', leader.id);
    await leader.raftNode.propose(cmd, 5_000);

    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'post-heal-entity', 8_000);
    }

    // Exactly one leader across all nodes.
    const leaders = [0, 1, 2].filter((i) => harness.getNode(i).raftNode.isLeader());
    expect(leaders).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // 5. Writes before partition survive after heal
  // ---------------------------------------------------------------------------
  it('writes before partition survive after heal', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
    });
    await harness.start();

    // Write 3 entities to the initial leader (all nodes are connected).
    for (let n = 1; n <= 3; n++) {
      await proposeWithRetry(harness, makeEntityCommand(`pre-partition-${n}`, 'any'));
    }

    // Verify all 3 pre-partition entities landed on all nodes.
    for (let i = 0; i < 3; i++) {
      for (let n = 1; n <= 3; n++) {
        await harness.waitForEntity(i, `pre-partition-${n}`, 5_000);
      }
    }

    // Partition node 0 away from nodes 1 and 2.
    harness.partition([0]);

    // Write 2 more entities via the majority (nodes 1 and 2).
    for (let n = 4; n <= 5; n++) {
      await proposeWithRetry(harness, makeEntityCommand(`post-partition-${n}`, 'any'));
    }

    // Verify the 2 new entities are on at least the majority nodes.
    const majorityIndices = [1, 2];
    for (const mi of majorityIndices) {
      for (let n = 4; n <= 5; n++) {
        await harness.waitForEntity(mi, `post-partition-${n}`, 5_000);
      }
    }

    // Heal the partition — node 0 should catch up with all 5 entities.
    harness.healPartitions();
    await harness.waitForConsensus(10_000);

    for (let n = 1; n <= 5; n++) {
      const entityId = n <= 3 ? `pre-partition-${n}` : `post-partition-${n}`;
      for (let i = 0; i < 3; i++) {
        await harness.waitForEntity(i, entityId, 8_000);
      }
    }
  });
});
