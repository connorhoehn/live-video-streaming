/**
 * fencing-and-dedup.integration.test.ts
 *
 * Integration tests for two Raft-backed features:
 *   1. Fencing tokens — DistributedLock acquire / release / re-acquire through
 *      a RaftEntityRegistry, verifying lock acquisition, fencing token
 *      generation, and cross-node replication of lock entities.
 *   2. Client-session deduplication — RaftNode.proposeWithDedup returning a
 *      cached result (index === -1) for duplicate (sessionId, seqNum) pairs.
 *
 * Uses a 3-node in-process cluster via RaftClusterHarness.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { RaftCommand } from '../../../../src/cluster/raft/types';

jest.setTimeout(30_000);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll until `predicate` returns true, or throw after `timeoutMs`.
 */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Fencing Token Tests
// ---------------------------------------------------------------------------

describe('Raft fencing tokens (DistributedLock through RaftEntityRegistry)', () => {
  let harness: RaftClusterHarness;

  beforeAll(async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();
    // Wait for full consensus so the leader's noop entry is committed and
    // the cluster is stable before we start lock operations.
    await harness.waitForConsensus();
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('acquires a lock through the Raft registry', async () => {
    const leader = await harness.waitForLeader();
    const handle = await leader.lock.tryAcquire('lock-acquire-test');

    expect(handle).not.toBeNull();
    expect(handle!.lockId).toBe('lock-acquire-test');
    expect(handle!.nodeId).toBe(leader.id);
    expect(handle!.fencingToken > 0n).toBe(true);

    // The lock entity should be visible on the leader's state machine.
    const entity = leader.registry.getEntity('lock-acquire-test');
    expect(entity).not.toBeNull();
    expect(entity!.ownerNodeId).toBe(leader.id);

    // Cleanup
    await leader.lock.release(handle!);
  });

  it('produces a monotonically increasing fencing token across acquire-release cycles', async () => {
    const leader = await harness.waitForLeader();
    const lockId = 'lock-monotonic-test';

    // First acquire
    const handle1 = await leader.lock.tryAcquire(lockId);
    expect(handle1).not.toBeNull();
    const token1 = handle1!.fencingToken;
    expect(token1 > 0n).toBe(true);

    // Release
    await leader.lock.release(handle1!);

    // Wait for the lock entity to be fully removed so the next acquire
    // succeeds (proposeEntity is idempotent-reject when the entity exists).
    await waitFor(() => leader.registry.getEntity(lockId) === null);

    // Second acquire
    const handle2 = await leader.lock.tryAcquire(lockId);
    expect(handle2).not.toBeNull();
    const token2 = handle2!.fencingToken;
    expect(token2 > 0n).toBe(true);

    // applyRemoteUpdate now routes through Raft, so the fence sidecar
    // counter persists across release/re-acquire cycles. Token 2 must be
    // strictly greater than token 1.
    expect(token2 > token1).toBe(true);

    // Cleanup
    await leader.lock.release(handle2!);
  });

  it('replicates the lock entity to follower state machines', async () => {
    const leader = await harness.waitForLeader();
    const lockId = 'lock-fence-repl-test';
    const fenceEntityId = `__fence__:${lockId}`;

    // Acquire on the leader — creates the lock entity through Raft.
    const handle = await leader.lock.tryAcquire(lockId);
    expect(handle).not.toBeNull();

    // Wait for the lock entity to replicate to all followers.
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < harness.nodes.length; i++) {
      const node = harness.nodes[i];
      if (node.id === leader.id) continue;
      await harness.waitForEntity(i, lockId, 5000);
    }

    // Verify the lock entity is visible on each follower with correct owner.
    for (const follower of followers) {
      const lockEntity = follower.raftNode.getStateMachine().getEntity(lockId);
      expect(lockEntity).not.toBeNull();
      expect(lockEntity!.ownerNodeId).toBe(leader.id);
    }

    // The fence sidecar (__fence__:lockId) is now written through Raft
    // (applyRemoteUpdate routes through the Raft log), so it should
    // replicate to all followers.
    const leaderFence = leader.raftNode.getStateMachine().getEntity(fenceEntityId);
    expect(leaderFence).not.toBeNull();

    for (const follower of followers) {
      const followerIndex = harness.nodes.indexOf(follower);
      await harness.waitForEntity(followerIndex, fenceEntityId, 5000);
      const followerFence = follower.raftNode.getStateMachine().getEntity(fenceEntityId);
      expect(followerFence).not.toBeNull();
      const rawToken = String(
        (followerFence!.metadata as Record<string, unknown>)?.fencingToken ?? '0',
      );
      expect(BigInt(rawToken)).toBeGreaterThan(0n);
    }

    // Cleanup
    await leader.lock.release(handle!);
  });
});

// ---------------------------------------------------------------------------
// Client Session Dedup Tests
// ---------------------------------------------------------------------------

describe('Raft client-session deduplication (proposeWithDedup)', () => {
  let harness: RaftClusterHarness;

  beforeEach(async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  it('returns a cached result for a duplicate (sessionId, seqNum) pair', async () => {
    const leader = await harness.waitForConsensus();

    const command: RaftCommand = {
      type: 'entity-update',
      update: {
        entityId: 'dedup-test-1',
        ownerNodeId: leader.id,
        version: 0,
        timestamp: Date.now(),
        operation: 'CREATE',
        metadata: {},
      },
    };

    // First proposal — should commit and apply normally.
    const result1 = await leader.raftNode.proposeWithDedup('session-1', 1, command);
    expect(result1.index).toBeGreaterThan(0);

    // Verify the entity was created in the state machine.
    await waitFor(
      () => leader.raftNode.getStateMachine().getEntity('dedup-test-1') !== null,
      3000,
    );
    const entity = leader.raftNode.getStateMachine().getEntity('dedup-test-1');
    expect(entity).not.toBeNull();

    // Second proposal — same sessionId + seqNum — should be deduped.
    const result2 = await leader.raftNode.proposeWithDedup('session-1', 1, command);
    expect(result2.index).toBe(-1); // dedup hit sentinel
  });

  it('does not dedup proposals with different sequence numbers', async () => {
    const leader = await harness.waitForConsensus();

    const makeCommand = (entityId: string): RaftCommand => ({
      type: 'entity-update',
      update: {
        entityId,
        ownerNodeId: leader.id,
        version: 0,
        timestamp: Date.now(),
        operation: 'CREATE',
        metadata: {},
      },
    });

    // seq=1 — creates entity-a
    const result1 = await leader.raftNode.proposeWithDedup(
      'session-2',
      1,
      makeCommand('dedup-diff-seq-a'),
    );
    expect(result1.index).toBeGreaterThan(0);

    // seq=2 — creates entity-b (different sequence number, same session)
    const result2 = await leader.raftNode.proposeWithDedup(
      'session-2',
      2,
      makeCommand('dedup-diff-seq-b'),
    );
    expect(result2.index).toBeGreaterThan(0);

    // Both entities should exist in the state machine. Use waitFor in case
    // the state machine application has a brief propagation delay.
    await waitFor(
      () => leader.raftNode.getStateMachine().getEntity('dedup-diff-seq-a') !== null,
      3000,
    );
    await waitFor(
      () => leader.raftNode.getStateMachine().getEntity('dedup-diff-seq-b') !== null,
      3000,
    );

    const entityA = leader.raftNode.getStateMachine().getEntity('dedup-diff-seq-a');
    const entityB = leader.raftNode.getStateMachine().getEntity('dedup-diff-seq-b');
    expect(entityA).not.toBeNull();
    expect(entityB).not.toBeNull();

    // The two results should have different log indices (both were committed).
    expect(result1.index).not.toBe(result2.index);
  });
});
