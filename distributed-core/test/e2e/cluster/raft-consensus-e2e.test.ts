/**
 * Raft Consensus End-to-End Test
 *
 * Demonstrates the full Raft consensus pipeline running across N in-process
 * nodes, each wired together via InMemoryAdapter transport.  The stack under
 * test per node is:
 *
 *   Transport -> ClusterManager -> PeerMessaging -> RaftLog ->
 *   RaftNode -> RaftEntityRegistry -> DistributedLock
 *
 * The RaftClusterHarness handles all wiring and lifecycle so each test can
 * focus on the consensus behaviour it wants to verify.
 *
 * Scenarios covered:
 *   1. Leader election + basic write replication
 *   2. Linearizable write ordering across nodes
 *   3. Follower-to-leader write forwarding via RaftEntityRegistry
 *   4. Leader failure, re-election, and data durability
 *   5. DistributedLock fencing-token monotonicity through Raft
 */

import { describe, test, beforeEach, afterEach, expect } from '@jest/globals';
import { RaftClusterHarness, RaftTestNode } from '../../harnesses/raft-cluster-harness';
import type { RaftCommand } from '../../../src/cluster/raft/types';
import { LeadershipLostError } from '../../../src/cluster/raft/errors';
import type { EntityUpdate } from '../../../src/cluster/entity/types';

jest.setTimeout(30_000);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Propose a command to the current leader with automatic retry.
 *
 * During election churn (e.g. right after a leader failure) the first few
 * proposals may hit a LeadershipLostError or a brief window where no leader
 * is available.  This helper retries up to `maxRetries` times with a short
 * back-off so the test stays deterministic without brittle sleep() calls.
 */
async function proposeWithRetry(
  harness: RaftClusterHarness,
  command: RaftCommand,
  maxRetries = 5,
): Promise<void> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const leader = await harness.waitForLeader(10_000);
    try {
      await leader.raftNode.propose(command, 3_000);
      return;
    } catch (err) {
      if (attempt === maxRetries - 1) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

/**
 * Build an entity-update RaftCommand for a CREATE operation.
 */
function makeEntityCommand(entityId: string, ownerNodeId: string): RaftCommand {
  return {
    type: 'entity-update',
    update: {
      entityId,
      ownerNodeId,
      version: 0,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    },
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Raft Consensus E2E', () => {
  let harness: RaftClusterHarness;

  // Spin up a fresh 3-node cluster for every test to avoid state leakage.
  beforeEach(async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  // -------------------------------------------------------------------------
  // 1. Leader election + basic write replication
  // -------------------------------------------------------------------------

  test('3-node cluster elects a leader and replicates a write to all nodes', async () => {
    // Wait for all nodes to agree on a single leader.
    const leader = await harness.waitForConsensus(10_000);
    expect(leader).toBeDefined();
    expect(leader.raftNode.isLeader()).toBe(true);

    // There should be exactly one leader and two followers.
    const followers = harness.getFollowers();
    expect(followers.length).toBe(2);

    // Propose a single entity-update command through the leader.
    const entityId = 'e2e-entity-basic';
    const command = makeEntityCommand(entityId, leader.id);
    await leader.raftNode.propose(command, 5_000);

    // Verify the entity appears on every node's state machine,
    // confirming that the log entry was replicated and applied.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, entityId, 5_000);
      const entity = harness.getNode(i).raftNode.getStateMachine().getEntity(entityId);
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe(entityId);
    }
  });

  // -------------------------------------------------------------------------
  // 2. Linearizable write ordering
  // -------------------------------------------------------------------------

  test('sequential writes are linearizable — all nodes agree on log order', async () => {
    const leader = await harness.waitForLeader(10_000);

    // Write 5 entities sequentially through the leader.
    const entityIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const entityId = `e2e-linear-${i}`;
      entityIds.push(entityId);
      const command = makeEntityCommand(entityId, leader.id);
      await leader.raftNode.propose(command, 5_000);
    }

    // Wait for the last entity to be visible on every node, which
    // implies all prior entries are also committed and applied.
    const lastEntity = entityIds[entityIds.length - 1];
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, lastEntity, 5_000);
    }

    // All running nodes should agree on the same lastLogIndex, meaning
    // the log suffix produced by these 5 writes is identical everywhere.
    const indices = harness.nodes.map((n) => n.raftNode.getLastLogIndex());
    expect(indices[0]).toBeGreaterThanOrEqual(5);
    expect(indices[0]).toBe(indices[1]);
    expect(indices[1]).toBe(indices[2]);

    // Double-check that every entity is present on every node.
    for (const eid of entityIds) {
      for (let i = 0; i < 3; i++) {
        const entity = harness.getNode(i).raftNode.getStateMachine().getEntity(eid);
        expect(entity).not.toBeNull();
      }
    }
  });

  // -------------------------------------------------------------------------
  // 3. Follower forwarding via RaftEntityRegistry
  // -------------------------------------------------------------------------

  test('follower forwards a proposeEntity() call to the leader transparently', async () => {
    // Wait for full consensus so every follower knows the leader ID.
    const leader = await harness.waitForConsensus(10_000);

    // Pick a follower — the registry on this node should forward the write
    // to the leader automatically via RaftRpcRouter.
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThan(0);
    const follower = followers[0];

    const entityId = 'e2e-forwarded-entity';
    const record = await follower.registry.proposeEntity(entityId, { key: 'value' });

    // The registry should return a valid EntityRecord.
    expect(record).toBeDefined();
    expect(record.entityId).toBe(entityId);

    // Verify the entity is committed and visible on all nodes.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, entityId, 5_000);
      const entity = harness.getNode(i).raftNode.getStateMachine().getEntity(entityId);
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe(entityId);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Leader failure triggers re-election
  // -------------------------------------------------------------------------

  test('cluster re-elects after leader failure and preserves committed data', async () => {
    const oldLeader = await harness.waitForLeader(10_000);
    const oldLeaderIndex = harness.nodes.indexOf(oldLeader);

    // Write an entity through the original leader so we can check
    // durability after the failover.
    const survivingEntity = 'e2e-survive-failover';
    const command = makeEntityCommand(survivingEntity, oldLeader.id);
    await oldLeader.raftNode.propose(command, 5_000);

    // Wait until the entity is replicated to all nodes before killing
    // the leader — this guarantees a committed majority.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, survivingEntity, 5_000);
    }

    // Kill the leader.  The remaining two nodes form a majority and
    // should elect a new leader.
    await harness.killNode(oldLeaderIndex);

    const newLeader = await harness.waitForLeader(15_000);
    expect(newLeader).toBeDefined();
    expect(newLeader.id).not.toBe(oldLeader.id);
    expect(newLeader.raftNode.isLeader()).toBe(true);

    // Verify that previously committed data survived the failover.
    const entity = newLeader.raftNode.getStateMachine().getEntity(survivingEntity);
    expect(entity).not.toBeNull();
    expect(entity!.entityId).toBe(survivingEntity);

    // Write new data through the new leader (with retry because the
    // new term may still be stabilizing).
    const postFailoverEntity = 'e2e-post-failover';
    await proposeWithRetry(harness, makeEntityCommand(postFailoverEntity, newLeader.id));

    // The new entity should replicate to both surviving nodes.
    for (const node of harness.nodes) {
      if (!node.raftNode.isRunning()) continue;
      const idx = harness.nodes.indexOf(node);
      await harness.waitForEntity(idx, postFailoverEntity, 5_000);
      const rec = node.raftNode.getStateMachine().getEntity(postFailoverEntity);
      expect(rec).not.toBeNull();
    }
  });

  // -------------------------------------------------------------------------
  // 5. DistributedLock fencing tokens through Raft
  // -------------------------------------------------------------------------

  test('DistributedLock issues strictly increasing fencing tokens', async () => {
    const leader = await harness.waitForLeader(10_000);

    const lockResource = 'e2e-lock-resource';

    // First acquisition — fencing token should be > 0.
    const handle1 = await leader.lock.acquire(lockResource);
    expect(handle1).toBeDefined();
    expect(handle1.fencingToken).toBeGreaterThan(0n);

    const firstToken = handle1.fencingToken;

    // Release the lock.
    await leader.lock.release(handle1);
    expect(leader.lock.isHeldLocally(lockResource)).toBe(false);

    // Re-acquire — the new fencing token must be strictly larger than
    // the first, proving monotonicity even across release/re-acquire
    // cycles.
    const handle2 = await leader.lock.acquire(lockResource);
    expect(handle2).toBeDefined();
    expect(handle2.fencingToken).toBeGreaterThan(firstToken);

    // Clean up.
    await leader.lock.release(handle2);
  });
});
