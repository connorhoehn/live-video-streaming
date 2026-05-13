/**
 * Linearizable reads integration test.
 *
 * Verifies that ReadIndexProtocol (now wired into RaftNode) provides
 * linearizable read guarantees:
 *   1. readIndex() on the leader returns committed data
 *   2. handleClientRead forwarding works (follower→leader)
 *   3. readIndex() rejects on non-leader
 */

import { describe, test, beforeEach, afterEach, expect } from '@jest/globals';
import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { NotLeaderError } from '../../../../src/cluster/raft/errors';

jest.setTimeout(30_000);

describe('Linearizable reads', () => {
  let harness: RaftClusterHarness;

  beforeEach(async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  test('readIndex on leader returns committed index after writes', async () => {
    const leader = await harness.waitForConsensus(15_000);

    // Write an entity through the leader.
    const entityId = 'read-test-entity';
    await leader.raftNode.propose(
      {
        type: 'entity-update',
        update: {
          entityId,
          ownerNodeId: leader.id,
          version: 0,
          timestamp: Date.now(),
          operation: 'CREATE',
          metadata: { value: 42 },
        },
      },
      5_000,
    );

    // readIndex should succeed and return an index >= the entity's log position.
    const readIdx = await leader.raftNode.readIndex();
    expect(readIdx).toBeGreaterThan(0);

    // The entity should be readable from the state machine.
    const entity = leader.raftNode.getStateMachine().getEntity(entityId);
    expect(entity).not.toBeNull();
    expect(entity!.entityId).toBe(entityId);
  });

  test('readIndex rejects on follower with NotLeaderError', async () => {
    await harness.waitForConsensus(15_000);
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThan(0);

    const follower = followers[0];
    await expect(follower.raftNode.readIndex()).rejects.toThrow(NotLeaderError);
  });

  test('follower can read committed data via RPC forwarding to leader', async () => {
    const leader = await harness.waitForConsensus(15_000);

    // Write entity through leader.
    const entityId = 'forwarded-read-entity';
    await leader.raftNode.propose(
      {
        type: 'entity-update',
        update: {
          entityId,
          ownerNodeId: leader.id,
          version: 0,
          timestamp: Date.now(),
          operation: 'CREATE',
          metadata: { data: 'test' },
        },
      },
      5_000,
    );

    // Wait for replication to all nodes.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, entityId, 5_000);
    }

    // Follower reads directly from local state machine (sync path).
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThan(0);
    const follower = followers[0];

    const localEntity = follower.raftNode.getStateMachine().getEntity(entityId);
    expect(localEntity).not.toBeNull();
    expect(localEntity!.entityId).toBe(entityId);

    // Also verify via forwardRead RPC (async linearizable path).
    const resp = await follower.rpcRouter.forwardRead(leader.id, { entityId });
    expect(resp.success).toBe(true);
    expect(resp.record).not.toBeNull();
    expect(resp.record!.entityId).toBe(entityId);
  });

  test('multiple sequential reads after writes see all data', async () => {
    const leader = await harness.waitForConsensus(15_000);

    // Write 5 entities.
    for (let i = 0; i < 5; i++) {
      await leader.raftNode.propose(
        {
          type: 'entity-update',
          update: {
            entityId: `seq-read-${i}`,
            ownerNodeId: leader.id,
            version: 0,
            timestamp: Date.now(),
            operation: 'CREATE',
            metadata: { i },
          },
        },
        5_000,
      );
    }

    // readIndex should confirm leadership and return committed index.
    const readIdx = await leader.raftNode.readIndex();
    expect(readIdx).toBeGreaterThanOrEqual(5);

    // All entities should be visible.
    for (let i = 0; i < 5; i++) {
      const entity = leader.raftNode.getStateMachine().getEntity(`seq-read-${i}`);
      expect(entity).not.toBeNull();
    }
  });
});
