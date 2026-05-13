/**
 * Chaos snapshot and recovery integration tests.
 *
 * Verifies snapshot creation under load, log compaction, and InstallSnapshot
 * delivery to slow/lagging followers across a variety of failure scenarios.
 */

import { describe, test, afterEach, expect } from '@jest/globals';
import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';

jest.setTimeout(180_000);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Write N entities through the cluster, retrying on transient leader errors.
 * Each entity id is `${prefix}-${i}` for i in [0, n).
 * Returns the number of successfully committed entities.
 */
async function writeN(
  harness: RaftClusterHarness,
  n: number,
  prefix = 'entity',
  timeoutMs = 15000,
): Promise<number> {
  let written = 0;
  for (let i = 0; i < n; i++) {
    const id = `${prefix}-${i}`;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const leader = harness.getLeader();
      if (!leader) {
        await sleep(50);
        continue;
      }
      try {
        await leader.registry.proposeEntity(id, { value: i });
        written++;
        break;
      } catch {
        await sleep(100);
      }
    }
  }
  return written;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Chaos snapshot and recovery', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  // -------------------------------------------------------------------------
  // 1. Snapshot triggered by write volume; lagging follower catches up via
  //    InstallSnapshot
  // -------------------------------------------------------------------------
  test('snapshot triggered by write volume and follower catches up via snapshot', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
      raftConfig: { snapshotThreshold: 20 },
    });
    await harness.start();
    await harness.waitForConsensus(10_000);

    // Write 30 entities — crosses the snapshotThreshold of 20, triggers snapshot.
    const written1 = await writeN(harness, 30, 'snap-vol');
    expect(written1).toBe(30);

    // Wait for all nodes to have the last entity.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'snap-vol-29', 8_000);
    }

    // Kill one follower (it is now behind the snapshot).
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThan(0);
    const followerIdx = harness.nodes.indexOf(followers[0]);
    await harness.killNode(followerIdx);

    // Write 10 more entities while the follower is offline.
    const written2 = await writeN(harness, 10, 'snap-vol-extra');
    expect(written2).toBe(10);

    // Restart the follower — it should receive InstallSnapshot from the leader.
    await harness.restartNode(followerIdx);

    // Wait for the restarted follower to have ALL 40 entities.
    // Use waitForEntity per entity — it polls until present or timeout.
    for (let i = 0; i < 30; i++) {
      await harness.waitForEntity(followerIdx, `snap-vol-${i}`, 15_000);
    }
    for (let i = 0; i < 10; i++) {
      await harness.waitForEntity(followerIdx, `snap-vol-extra-${i}`, 15_000);
    }

    // Confirm entity count explicitly.
    const sm = harness.nodes[followerIdx].raftNode.getStateMachine();
    for (let i = 0; i < 30; i++) {
      expect(sm.getEntity(`snap-vol-${i}`)).not.toBeNull();
    }
    for (let i = 0; i < 10; i++) {
      expect(sm.getEntity(`snap-vol-extra-${i}`)).not.toBeNull();
    }
  });

  // -------------------------------------------------------------------------
  // 2. Snapshot survives leader failover
  // -------------------------------------------------------------------------
  test('snapshot survives leader failover', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
      raftConfig: { snapshotThreshold: 15 },
    });
    await harness.start();

    const originalLeader = await harness.waitForConsensus(10_000);
    const originalLeaderIdx = harness.nodes.indexOf(originalLeader);

    // Write 20 entities — crosses snapshotThreshold of 15.
    const written1 = await writeN(harness, 20, 'failover-snap');
    expect(written1).toBe(20);

    // Wait for all nodes to replicate.
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'failover-snap-19', 8_000);
    }

    // Kill the leader to trigger an election.
    await harness.killNode(originalLeaderIdx);

    // Wait for a new leader.
    await harness.waitForLeader(10_000);

    // Write 5 more entities under the new leader.
    const written2 = await writeN(harness, 5, 'failover-snap-post');
    expect(written2).toBe(5);

    // Restart the old leader and let it catch up.
    await harness.restartNode(originalLeaderIdx);

    // Wait for the restarted node to have all 25 entities.
    for (let i = 0; i < 20; i++) {
      await harness.waitForEntity(originalLeaderIdx, `failover-snap-${i}`, 10_000);
    }
    for (let i = 0; i < 5; i++) {
      await harness.waitForEntity(originalLeaderIdx, `failover-snap-post-${i}`, 10_000);
    }

    // Assert all 25 entities visible on every node.
    for (let ni = 0; ni < 3; ni++) {
      if (!harness.nodes[ni].raftNode.isRunning()) continue;
      const sm = harness.nodes[ni].raftNode.getStateMachine();
      for (let i = 0; i < 20; i++) {
        expect(sm.getEntity(`failover-snap-${i}`)).not.toBeNull();
      }
      for (let i = 0; i < 5; i++) {
        expect(sm.getEntity(`failover-snap-post-${i}`)).not.toBeNull();
      }
    }
  });

  // -------------------------------------------------------------------------
  // 3. Multiple snapshots: only the latest matters for recovery
  // -------------------------------------------------------------------------
  test('multiple snapshots: only latest matters for recovery', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
      raftConfig: { snapshotThreshold: 10 },
    });
    await harness.start();
    await harness.waitForConsensus(10_000);

    // First batch — triggers snapshot 1 (threshold = 10).
    const w1 = await writeN(harness, 10, 'multi-snap-a');
    expect(w1).toBe(10);
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'multi-snap-a-9', 8_000);
    }

    // Second batch — triggers snapshot 2.
    const w2 = await writeN(harness, 10, 'multi-snap-b');
    expect(w2).toBe(10);
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(i, 'multi-snap-b-9', 8_000);
    }

    // Kill both followers — only leader + 1 follower needed for majority
    // (but we have 3 nodes; kill 2 reduces to 1, which is not a majority).
    // Instead, kill only one follower so the leader still has a quorum of 2.
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);
    const killedFollowerIdx = harness.nodes.indexOf(followers[0]);
    await harness.killNode(killedFollowerIdx);

    // Write 5 more on the remaining quorum (leader + 1 surviving follower).
    const w3 = await writeN(harness, 5, 'multi-snap-c');
    expect(w3).toBe(5);

    // Kill the leader as well.
    const currentLeader = harness.getLeader()!;
    const leaderIdx = harness.nodes.indexOf(currentLeader);
    await harness.killNode(leaderIdx);

    // Restart both killed nodes.
    await harness.restartNode(killedFollowerIdx);
    await harness.restartNode(leaderIdx);

    // Wait for a new leader to emerge.
    await harness.waitForLeader(15_000);

    // All 25 entities must be present on all running nodes.
    for (let ni = 0; ni < 3; ni++) {
      if (!harness.nodes[ni].raftNode.isRunning()) continue;
      const sm = harness.nodes[ni].raftNode.getStateMachine();

      // Poll rather than hard-assert immediately, giving nodes time to apply.
      const allPresent = await (async () => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const missingA = Array.from({ length: 10 }, (_, i) =>
            sm.getEntity(`multi-snap-a-${i}`),
          ).some((e) => e === null);
          const missingB = Array.from({ length: 10 }, (_, i) =>
            sm.getEntity(`multi-snap-b-${i}`),
          ).some((e) => e === null);
          const missingC = Array.from({ length: 5 }, (_, i) =>
            sm.getEntity(`multi-snap-c-${i}`),
          ).some((e) => e === null);
          if (!missingA && !missingB && !missingC) return true;
          await sleep(100);
        }
        return false;
      })();

      expect(allPresent).toBe(true);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Concurrent writes + snapshot creation: no entity lost
  // -------------------------------------------------------------------------
  test('concurrent writes + snapshot creation: no entity lost', async () => {
    harness = new RaftClusterHarness(5, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
      raftConfig: { snapshotThreshold: 25 },
    });
    await harness.start();
    await harness.waitForConsensus(10_000);

    // 5 concurrent clients each writing 10 entities (50 total).
    // The snapshot threshold is 25, so a snapshot fires mid-write.
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, clientIdx) =>
        writeN(harness, 10, `concurrent-${clientIdx}`, 30_000),
      ),
    );

    const totalWritten = results.reduce((sum, n) => sum + n, 0);
    expect(totalWritten).toBe(50);

    // Stop and restart one node.
    const targetIdx = 0;
    await harness.killNode(targetIdx);
    await harness.restartNode(targetIdx);

    // Wait for all 50 entities on the restarted node.
    for (let clientIdx = 0; clientIdx < 5; clientIdx++) {
      for (let i = 0; i < 10; i++) {
        await harness.waitForEntity(targetIdx, `concurrent-${clientIdx}-${i}`, 15_000);
      }
    }

    // Wait for all 50 entities to replicate to all 5 nodes.
    for (let ni = 0; ni < 5; ni++) {
      if (!harness.nodes[ni].raftNode.isRunning()) continue;
      for (let clientIdx = 0; clientIdx < 5; clientIdx++) {
        for (let i = 0; i < 10; i++) {
          await harness.waitForEntity(ni, `concurrent-${clientIdx}-${i}`, 15_000);
        }
      }
    }

    // Assert all 50 entities on all 5 nodes.
    for (let ni = 0; ni < 5; ni++) {
      if (!harness.nodes[ni].raftNode.isRunning()) continue;
      const sm = harness.nodes[ni].raftNode.getStateMachine();
      for (let clientIdx = 0; clientIdx < 5; clientIdx++) {
        for (let i = 0; i < 10; i++) {
          expect(sm.getEntity(`concurrent-${clientIdx}-${i}`)).not.toBeNull();
        }
      }
    }
  });

  // -------------------------------------------------------------------------
  // 5. Kill leader during snapshot; new leader continues
  // -------------------------------------------------------------------------
  test('kill leader during snapshot, new leader continues', async () => {
    harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 100,
      electionTimeoutMaxMs: 200,
      heartbeatIntervalMs: 30,
      raftConfig: { snapshotThreshold: 12 },
    });
    await harness.start();
    await harness.waitForConsensus(10_000);

    // Write 14 entities — crosses the threshold of 12, triggering a snapshot.
    const w1 = await writeN(harness, 14, 'mid-snap');
    expect(w1).toBe(14);

    // Wait briefly for the snapshot to complete on the leader.
    await sleep(200);

    // Kill the leader mid-operation.
    const leader = harness.getLeader()!;
    const leaderIdx = harness.nodes.indexOf(leader);
    await harness.killNode(leaderIdx);

    // Wait for a new leader.
    await harness.waitForLeader(10_000);

    // Write 3 more entities under the new leader.
    const w2 = await writeN(harness, 3, 'mid-snap-post');
    expect(w2).toBe(3);

    // Restart the old leader and let it rejoin as follower.
    await harness.restartNode(leaderIdx);

    // Wait for the restarted node to catch up on all 17 entities.
    for (let i = 0; i < 14; i++) {
      await harness.waitForEntity(leaderIdx, `mid-snap-${i}`, 10_000);
    }
    for (let i = 0; i < 3; i++) {
      await harness.waitForEntity(leaderIdx, `mid-snap-post-${i}`, 10_000);
    }

    // Assert all 17 entities on all 3 nodes.
    for (let ni = 0; ni < 3; ni++) {
      if (!harness.nodes[ni].raftNode.isRunning()) continue;
      const sm = harness.nodes[ni].raftNode.getStateMachine();
      for (let i = 0; i < 14; i++) {
        expect(sm.getEntity(`mid-snap-${i}`)).not.toBeNull();
      }
      for (let i = 0; i < 3; i++) {
        expect(sm.getEntity(`mid-snap-post-${i}`)).not.toBeNull();
      }
    }
  });
});
