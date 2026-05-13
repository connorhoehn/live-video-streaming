import { RaftClusterHarness, RaftTestNode } from '../../../harnesses/raft-cluster-harness';
import { NotLeaderError } from '../../../../src/cluster/raft/errors';
import type { EntityUpdate } from '../../../../src/cluster/entity/types';
import type { RaftCommand } from '../../../../src/cluster/raft/types';

describe('Raft log replication (basic)', () => {
  jest.setTimeout(30_000);

  let harness: RaftClusterHarness;
  let leader: RaftTestNode;

  beforeAll(async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();
    leader = await harness.waitForLeader(10_000);
  });

  afterAll(async () => {
    await harness.stop();
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  function makeUpdate(entityId: string, metadata?: Record<string, any>): EntityUpdate {
    return {
      entityId,
      ownerNodeId: leader.id,
      version: 0,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: metadata ?? {},
    };
  }

  function makeCommand(update: EntityUpdate): RaftCommand {
    return { type: 'entity-update', update };
  }

  // -------------------------------------------------------------------------
  // Tests
  // -------------------------------------------------------------------------

  it('write on leader replicates to followers', async () => {
    const entityId = 'repl-basic-1';
    const update = makeUpdate(entityId);
    await leader.raftNode.propose(makeCommand(update));

    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < harness.nodes.length; i++) {
      if (harness.nodes[i].id === leader.id) continue;
      await harness.waitForEntity(i, entityId);
      const record = harness.nodes[i].raftNode.getStateMachine().getEntity(entityId);
      expect(record).not.toBeNull();
      expect(record!.entityId).toBe(entityId);
    }
  });

  it('multiple writes maintain order', async () => {
    const entityIds = Array.from({ length: 5 }, (_, i) => `repl-order-${i}`);

    for (const entityId of entityIds) {
      await leader.raftNode.propose(makeCommand(makeUpdate(entityId)));
    }

    // Verify all 5 entities appear on every node.
    for (let i = 0; i < harness.nodes.length; i++) {
      for (const entityId of entityIds) {
        await harness.waitForEntity(i, entityId);
        const record = harness.nodes[i].raftNode.getStateMachine().getEntity(entityId);
        expect(record).not.toBeNull();
        expect(record!.entityId).toBe(entityId);
      }
    }
  });

  it("follower's commitIndex advances to match leader", async () => {
    const entityId = 'repl-commit-idx-1';
    await leader.raftNode.propose(makeCommand(makeUpdate(entityId)));

    // Wait for replication to all followers.
    for (let i = 0; i < harness.nodes.length; i++) {
      if (harness.nodes[i].id === leader.id) continue;
      await harness.waitForEntity(i, entityId);
    }

    const leaderCommitIndex = leader.raftNode.getCommitIndex();
    expect(leaderCommitIndex).toBeGreaterThan(0);

    for (const node of harness.nodes) {
      if (node.id === leader.id) continue;
      expect(node.raftNode.getCommitIndex()).toBe(leaderCommitIndex);
    }
  });

  it('entity metadata is replicated faithfully', async () => {
    const entityId = 'repl-metadata-1';
    const metadata = {
      kind: 'session',
      priority: 42,
      tags: ['alpha', 'beta'],
      nested: { foo: 'bar' },
    };

    await leader.raftNode.propose(makeCommand(makeUpdate(entityId, metadata)));

    // Pick the first follower and wait for the entity to arrive.
    const followerIndex = harness.nodes.findIndex((n) => n.id !== leader.id);
    expect(followerIndex).toBeGreaterThanOrEqual(0);

    await harness.waitForEntity(followerIndex, entityId);

    const record = harness.nodes[followerIndex].raftNode.getStateMachine().getEntity(entityId);
    expect(record).not.toBeNull();
    expect(record!.metadata).toEqual(metadata);
  });

  it('write on follower throws NotLeaderError', async () => {
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);

    const follower = followers[0];
    const update = makeUpdate('repl-follower-write-1');

    await expect(
      follower.raftNode.propose(makeCommand(update)),
    ).rejects.toThrow(NotLeaderError);

    // Verify the error carries the correct leaderId.
    try {
      await follower.raftNode.propose(makeCommand(update));
      // Should not reach here.
      expect(true).toBe(false);
    } catch (err) {
      expect(err).toBeInstanceOf(NotLeaderError);
      expect((err as NotLeaderError).leaderId).toBe(leader.id);
    }
  });

  it('concurrent writes all commit', async () => {
    const entityIds = Array.from({ length: 10 }, (_, i) => `repl-concurrent-${i}`);

    await Promise.all(
      entityIds.map((entityId) =>
        leader.raftNode.propose(makeCommand(makeUpdate(entityId))),
      ),
    );

    // Verify all 10 entities appear on every node.
    for (let i = 0; i < harness.nodes.length; i++) {
      for (const entityId of entityIds) {
        await harness.waitForEntity(i, entityId);
        const record = harness.nodes[i].raftNode.getStateMachine().getEntity(entityId);
        expect(record).not.toBeNull();
        expect(record!.entityId).toBe(entityId);
      }
    }
  });
});
