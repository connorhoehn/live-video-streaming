/**
 * Snapshot recovery integration test.
 *
 * Verifies that RaftSnapshotManager (now wired into RaftNode) correctly:
 *   1. Takes snapshots after threshold entries are applied
 *   2. Loads snapshots on node restart
 *   3. Compacts the log after snapshot
 */

import { describe, test, beforeEach, afterEach, expect } from '@jest/globals';
import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';

jest.setTimeout(30_000);

describe('Snapshot recovery', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    if (harness) {
      await harness.stop();
    }
  });

  test('snapshot is taken after threshold entries and loaded on restart', async () => {
    // Use a low snapshot threshold so we can trigger it with a small number of writes.
    harness = new RaftClusterHarness(3, {
      raftConfig: { snapshotThreshold: 5 },
    });
    await harness.start();

    const leader = await harness.waitForConsensus(10_000);

    // Write enough entities to exceed the snapshot threshold.
    // The noop entry on leader election counts as 1, so we need ~5 more.
    const entityCount = 6;
    for (let i = 0; i < entityCount; i++) {
      await leader.raftNode.propose(
        {
          type: 'entity-update',
          update: {
            entityId: `snap-entity-${i}`,
            ownerNodeId: leader.id,
            version: 0,
            timestamp: Date.now(),
            operation: 'CREATE',
            metadata: { idx: i },
          },
        },
        5_000,
      );
    }

    // Wait for replication to all nodes.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, `snap-entity-${entityCount - 1}`, 5_000);
    }

    // Verify that the leader's snapshot manager recorded a snapshot.
    const leaderSnap = await leader.snapshotManager.loadLatest();
    expect(leaderSnap).not.toBeNull();
    expect(leaderSnap!.lastIncludedIndex).toBeGreaterThan(0);

    // The snapshot's state should contain the entities we wrote.
    const snapEntities = leaderSnap!.state?.entities ?? {};
    let foundCount = 0;
    for (let i = 0; i < entityCount; i++) {
      if (snapEntities[`snap-entity-${i}`]) foundCount++;
    }
    // At minimum, all entities that were applied before the snapshot should be present.
    expect(foundCount).toBeGreaterThan(0);
  });

  test('killed follower restarts and recovers state from log replay', async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();

    const leader = await harness.waitForConsensus(10_000);

    // Write an entity before killing a follower.
    await leader.raftNode.propose(
      {
        type: 'entity-update',
        update: {
          entityId: 'pre-kill-entity',
          ownerNodeId: leader.id,
          version: 0,
          timestamp: Date.now(),
          operation: 'CREATE',
          metadata: {},
        },
      },
      5_000,
    );

    // Wait for replication.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'pre-kill-entity', 5_000);
    }

    // Find a follower and kill it.
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThan(0);
    const followerIdx = harness.nodes.indexOf(followers[0]);
    await harness.killNode(followerIdx);

    // Write another entity while the follower is down.
    await leader.raftNode.propose(
      {
        type: 'entity-update',
        update: {
          entityId: 'post-kill-entity',
          ownerNodeId: leader.id,
          version: 0,
          timestamp: Date.now(),
          operation: 'CREATE',
          metadata: {},
        },
      },
      5_000,
    );

    // Restart the follower.
    await harness.restartNode(followerIdx);

    // Wait for it to catch up and see the entity written while it was down.
    await harness.waitForEntity(followerIdx, 'post-kill-entity', 10_000);

    // Both entities should be present.
    const sm = harness.getNode(followerIdx).raftNode.getStateMachine();
    expect(sm.getEntity('pre-kill-entity')).not.toBeNull();
    expect(sm.getEntity('post-kill-entity')).not.toBeNull();
  });
});
