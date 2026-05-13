/**
 * chaos-kill-restart.integration.test.ts
 *
 * Chaos engineering integration tests for the Raft consensus engine.
 * Uses ChaosOrchestrator to randomly kill and restart nodes while writes
 * are in flight, validating that Raft maintains correctness under disruption.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { ChaosOrchestrator } from '../../../harnesses/chaos-orchestrator';

jest.setTimeout(120_000);

const RAFT_OPTS = {
  electionTimeoutMinMs: 100,
  electionTimeoutMaxMs: 200,
  heartbeatIntervalMs: 30,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Propose an entity to the current leader, retrying on failure.
 * Returns true if the write succeeded, false if all retries exhausted.
 */
async function writeWithRetry(
  harness: RaftClusterHarness,
  entityId: string,
  metadata: Record<string, unknown>,
  maxRetries = 3,
): Promise<boolean> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const leader = harness.getLeader();
      if (!leader) {
        await sleep(100);
        continue;
      }
      await leader.registry.proposeEntity(entityId, metadata);
      return true;
    } catch {
      if (attempt < maxRetries - 1) {
        await sleep(100);
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------

describe('Chaos kill/restart — Raft integration', () => {
  let harness: RaftClusterHarness;
  let chaos: ChaosOrchestrator;

  afterEach(async () => {
    chaos?.stop();
    await chaos?.restoreAll();
    await harness?.stop();
  });

  // -------------------------------------------------------------------------
  // 1. 50 sequential writes complete correctly with random node kills
  // -------------------------------------------------------------------------
  it('50 sequential writes complete correctly with random node kills', async () => {
    harness = new RaftClusterHarness(5, RAFT_OPTS);
    await harness.start();
    await harness.waitForLeader(10_000);

    chaos = new ChaosOrchestrator(harness, {
      intervalMs: 200,
      killProbability: 0.4,
      restartProbability: 0.8,
      maxKilled: 2,
      protectLeader: false,
    });
    chaos.start();

    const successfulIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const entityId = `entity-${i}`;
      const ok = await writeWithRetry(harness, entityId, { index: i });
      if (ok) {
        successfulIds.push(entityId);
      }
    }

    chaos.stop();
    await chaos.restoreAll();

    await harness.waitForConsensus(15_000);

    // Wait for replication to propagate: successfully committed entities
    // should appear on all running nodes given enough time.
    const majority = Math.floor(harness.nodes.length / 2) + 1;
    for (const entityId of successfulIds) {
      for (let i = 0; i < harness.nodes.length; i++) {
        if (harness.nodes[i].raftNode.isRunning()) {
          await harness.waitForEntity(i, entityId, 10_000);
        }
      }
    }

    // Assert all successfully written entities exist on at least a majority of nodes
    for (const entityId of successfulIds) {
      let presentCount = 0;
      for (let i = 0; i < harness.nodes.length; i++) {
        const node = harness.nodes[i];
        if (!node.raftNode.isRunning()) continue;
        const entity = node.raftNode.getStateMachine().getEntity(entityId);
        if (entity) presentCount++;
      }
      expect(presentCount).toBeGreaterThanOrEqual(majority);
    }
  });

  // -------------------------------------------------------------------------
  // 2. No duplicate commits under concurrent writes + kills
  // -------------------------------------------------------------------------
  it('no duplicate commits under concurrent writes + kills', async () => {
    harness = new RaftClusterHarness(5, RAFT_OPTS);
    await harness.start();
    await harness.waitForLeader(10_000);

    chaos = new ChaosOrchestrator(harness, {
      intervalMs: 150,
      killProbability: 0.3,
      maxKilled: 2,
    });
    chaos.start();

    const NUM_CLIENTS = 5;
    const WRITES_PER_CLIENT = 10;
    const successfulIds = new Set<string>();

    // 5 concurrent clients each writing to distinct keys
    await Promise.all(
      Array.from({ length: NUM_CLIENTS }, async (_, clientIdx) => {
        for (let j = 0; j < WRITES_PER_CLIENT; j++) {
          const entityId = `client-${clientIdx}-entity-${j}`;
          const ok = await writeWithRetry(harness, entityId, { client: clientIdx, j });
          if (ok) {
            successfulIds.add(entityId);
          }
        }
      }),
    );

    chaos.stop();
    await chaos.restoreAll();
    await harness.waitForConsensus(15_000);

    // Wait for all successful entities to propagate to running nodes
    for (const entityId of Array.from(successfulIds)) {
      for (let i = 0; i < harness.nodes.length; i++) {
        if (harness.nodes[i].raftNode.isRunning()) {
          await harness.waitForEntity(i, entityId, 10_000);
        }
      }
    }

    // Assert each successfully written entity exists exactly once on each running node
    for (const entityId of Array.from(successfulIds)) {
      for (const node of harness.nodes) {
        if (!node.raftNode.isRunning()) continue;
        const entities = node.raftNode.getStateMachine().getAllKnownEntities();
        const matches = entities.filter((e) => e.entityId === entityId);
        expect(matches.length).toBe(1);
      }
    }

    // Total entity count on each running node must equal the number of successful writes
    const expectedCount = successfulIds.size;
    for (const node of harness.nodes) {
      if (!node.raftNode.isRunning()) continue;
      const all = node.raftNode.getStateMachine().getAllKnownEntities();
      // Filter only to our test entities
      const ourEntities = all.filter((e) =>
        e.entityId.startsWith('client-'),
      );
      expect(ourEntities.length).toBe(expectedCount);
    }
  });

  // -------------------------------------------------------------------------
  // 3. Cluster converges after repeated kill/restart cycles
  // -------------------------------------------------------------------------
  it('cluster converges after repeated kill/restart cycles', async () => {
    harness = new RaftClusterHarness(3, RAFT_OPTS);
    await harness.start();

    const NUM_ROUNDS = 10;

    for (let round = 0; round < NUM_ROUNDS; round++) {
      // Wait for a leader
      const leader = await harness.waitForLeader(10_000);
      const leaderIdx = harness.nodes.indexOf(leader);

      // Kill the current leader
      await harness.killNode(leaderIdx);

      await sleep(200);

      // Restart the killed leader
      await harness.restartNode(leaderIdx);

      // Wait for full consensus before writing — the restarted node
      // needs time to replay its WAL and rejoin the cluster.
      await harness.waitForConsensus(10_000);

      const newLeader = await harness.waitForLeader(10_000);
      const entityId = `round-${round}`;
      let written = false;
      for (let attempt = 0; attempt < 5 && !written; attempt++) {
        try {
          const currentLeader = harness.getLeader() ?? newLeader;
          await currentLeader.registry.proposeEntity(entityId, { round });
          written = true;
        } catch {
          await sleep(200);
        }
      }
      expect(written).toBe(true);
    }

    // Assert all 3 nodes have all 10 round entities
    for (let round = 0; round < NUM_ROUNDS; round++) {
      const entityId = `round-${round}`;
      for (let i = 0; i < harness.nodes.length; i++) {
        await harness.waitForEntity(i, entityId, 10_000);
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(entityId);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(entityId);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 4. Minority kills: cluster always has a leader
  // -------------------------------------------------------------------------
  it('minority kills: cluster always has a leader', async () => {
    harness = new RaftClusterHarness(5, RAFT_OPTS);
    await harness.start();
    await harness.waitForLeader(10_000);

    // Kill 2 nodes (minority of 5)
    await harness.killNode(0);
    await harness.killNode(1);

    // Cluster with 3 alive nodes (majority of 5) should still have a leader
    const leaderAfterMinorityKill = await harness.waitForLeader(3_000);
    expect(leaderAfterMinorityKill).not.toBeNull();

    // Kill a 3rd node — now 3 dead out of 5: no quorum
    await harness.killNode(2);

    // Wait and then verify NO leader (3 dead means only 2 alive, less than majority)
    await sleep(1_000);
    const leaderWithNoQuorum = harness.getLeader();
    expect(leaderWithNoQuorum).toBeNull();

    // Restart all killed nodes
    await harness.restartNode(0);
    await harness.restartNode(1);
    await harness.restartNode(2);

    // Cluster should re-elect a leader within 5 seconds
    const restoredLeader = await harness.waitForLeader(5_000);
    expect(restoredLeader).not.toBeNull();

    // Write an entity and verify all 5 nodes have it
    await harness.waitForConsensus(10_000);
    const finalLeader = harness.getLeader()!;
    const entityId = 'post-restore-entity';
    await finalLeader.registry.proposeEntity(entityId, { restored: true });

    for (let i = 0; i < harness.nodes.length; i++) {
      await harness.waitForEntity(i, entityId, 10_000);
      const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(entityId);
      expect(entity).not.toBeNull();
    }
  });

  // -------------------------------------------------------------------------
  // 5. Writes are durable after full cluster restart
  // -------------------------------------------------------------------------
  it('writes are durable after full cluster restart', async () => {
    harness = new RaftClusterHarness(3, RAFT_OPTS);
    await harness.start();

    const leader = await harness.waitForLeader(10_000);

    // Write 10 entities
    const NUM_ENTITIES = 10;
    const entityIds: string[] = [];
    for (let i = 0; i < NUM_ENTITIES; i++) {
      const entityId = `durable-entity-${i}`;
      await leader.registry.proposeEntity(entityId, { index: i });
      entityIds.push(entityId);
    }

    // Wait for all entities to replicate to all nodes
    for (let i = 0; i < harness.nodes.length; i++) {
      for (const entityId of entityIds) {
        await harness.waitForEntity(i, entityId, 10_000);
      }
    }

    // Stop ALL nodes cleanly (indices 0, 1, 2)
    await harness.killNode(0);
    await harness.killNode(1);
    await harness.killNode(2);

    // Restart all nodes (WAL replay should recover state)
    await harness.restartNode(0);
    await harness.restartNode(1);
    await harness.restartNode(2);

    // Wait for leader election after restart
    await harness.waitForLeader(10_000);
    await harness.waitForConsensus(15_000);

    // Assert all 10 entities are present on all nodes (recovered from WAL)
    for (let i = 0; i < harness.nodes.length; i++) {
      for (const entityId of entityIds) {
        await harness.waitForEntity(i, entityId, 10_000);
        const entity = harness.nodes[i].raftNode.getStateMachine().getEntity(entityId);
        expect(entity).not.toBeNull();
        expect(entity!.entityId).toBe(entityId);
      }
    }
  });
});
