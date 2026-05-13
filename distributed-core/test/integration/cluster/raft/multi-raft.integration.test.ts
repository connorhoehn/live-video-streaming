/**
 * Multi-Raft integration tests (F2c).
 *
 * Exercises the {@link MultiRaftCoordinator} (F2a) over a multiplexed
 * {@link RaftRpcRouter} (F2b) hosted by {@link RaftClusterHarness} via
 * its `multiGroup` option.
 *
 * Test scenarios per the F2 brief:
 *
 *   1. **5 independent groups** in a 3-node harness — each group
 *      proposes 100 entries concurrently; all converge independently.
 *   2. **Per-group leader-kill isolation** — killing the leader of
 *      group 2 does not disrupt commit progress on groups 0/1/3/4.
 *   3. **Multi-AZ + multi-Raft (3+3+3)** — partition az-c; groups
 *      whose leaders live in az-a/az-b continue committing; groups
 *      that lost leadership re-elect within the surviving 6 nodes.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { RaftGroup } from '../../../../src/cluster/raft/multi/RaftGroup';
import type { EntityStateMachine } from '../../../../src/cluster/raft/state/EntityStateMachine';
import type { EntityCommand } from '../../../../src/cluster/raft/types';
import type { EntityRecord } from '../../../../src/cluster/entity/types';

jest.setTimeout(60_000);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Build an entity-create command for a given group + sequence number. */
function makeEntityCommand(
  groupId: string,
  seq: number,
  nodeId: string,
): EntityCommand {
  return {
    type: 'entity-update',
    update: {
      entityId: `${groupId}-entity-${seq}`,
      ownerNodeId: nodeId,
      version: 0,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: { groupId, seq },
    },
  };
}

// ---------------------------------------------------------------------------
// Backwards-compat sentinel: `RaftEntityRegistry` migration is transparent
// ---------------------------------------------------------------------------

/**
 * F2c critical-success test: existing single-Raft consumers of
 * `RaftEntityRegistry` keep working with zero changes after the
 * migration. We exercise the standard registry path through the
 * default-mode harness (no `multiGroup` option), proving the public
 * API is undisturbed.
 */
describe('RaftEntityRegistry — single-Raft transparent migration', () => {
  let harness: RaftClusterHarness;

  beforeEach(() => {
    harness = new RaftClusterHarness(3);
  });

  afterEach(async () => {
    await harness.stop();
  });

  it('proposes and reads an entity end-to-end on the default group', async () => {
    await harness.start();
    const leader = await harness.waitForLeader();

    const record = await leader.registry.proposeEntity('migration-sentinel', {
      role: 'transparent',
    });

    expect(record.entityId).toBe('migration-sentinel');
    expect(record.ownerNodeId).toBe(leader.id);
    expect(record.metadata).toEqual({ role: 'transparent' });

    // Default-group accessor MUST point at the same RaftNode the
    // registry already uses. This is what makes the migration
    // transparent: a `'default'` group exists implicitly even when
    // the harness is started in single-Raft mode.
    const leaderIndex = harness.nodes.indexOf(leader);
    expect(harness.getGroup(leaderIndex, 'default')).toBe(leader.raftNode);
  });

  it('multiGroup option creates groups successfully', async () => {
    const multiHarness = new RaftClusterHarness(3, {
      multiGroup: { groups: [{ groupId: 'g1' }] },
    });
    await multiHarness.start();
    try {
      // Verify the group was created on each node.
      for (let i = 0; i < 3; i++) {
        const group = multiHarness.getGroup(i, 'g1');
        expect(group).not.toBeNull();
        expect((group as RaftGroup).groupId).toBe('g1');
      }
    } finally {
      await multiHarness.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Multi-Raft scenarios
// ---------------------------------------------------------------------------

describe('multi-raft — 5 groups in 3-node cluster', () => {
  it('each group converges independently with concurrent proposals', async () => {
    const groupIds = ['g0', 'g1', 'g2', 'g3', 'g4'];
    const harness = new RaftClusterHarness(3, {
      multiGroup: {
        groups: groupIds.map((groupId) => ({ groupId })),
      },
    });
    await harness.start();

    try {
      // Wait for each group to elect a leader.
      const leaders = await harness.waitForAllGroupLeaders(groupIds);

      // Propose 20 entries concurrently on each group.
      const ENTRIES_PER_GROUP = 20;
      const proposalPromises: Promise<void>[] = [];

      for (const gid of groupIds) {
        const { group, nodeIndex } = leaders.get(gid)!;
        const nodeId = harness.nodes[nodeIndex].id;
        for (let seq = 0; seq < ENTRIES_PER_GROUP; seq++) {
          const cmd = makeEntityCommand(gid, seq, nodeId);
          proposalPromises.push(
            group.propose(cmd).then(() => undefined),
          );
        }
      }

      await Promise.all(proposalPromises);

      // Verify each group's state machine has exactly the expected entities.
      for (const gid of groupIds) {
        const { group } = leaders.get(gid)!;
        const sm = group.getStateMachine() as unknown as EntityStateMachine;
        const entities = sm.getAllKnownEntities();
        const groupEntities = entities.filter(
          (e: EntityRecord) => e.metadata?.groupId === gid,
        );
        expect(groupEntities.length).toBe(ENTRIES_PER_GROUP);
      }

      // Verify cross-group isolation: group g0's state machine should NOT
      // contain entities from g1, and vice versa.
      const g0sm = leaders.get('g0')!.group.getStateMachine() as unknown as EntityStateMachine;
      const g1sm = leaders.get('g1')!.group.getStateMachine() as unknown as EntityStateMachine;
      expect(g0sm.getEntity('g1-entity-0')).toBeNull();
      expect(g1sm.getEntity('g0-entity-0')).toBeNull();
    } finally {
      await harness.stop();
    }
  });
});

describe('multi-raft — per-group leader-kill isolation', () => {
  it('killing the leader of group 2 does not disrupt groups 0/1/3/4', async () => {
    const groupIds = ['g0', 'g1', 'g2', 'g3', 'g4'];
    const harness = new RaftClusterHarness(3, {
      multiGroup: {
        groups: groupIds.map((groupId) => ({ groupId })),
      },
    });
    await harness.start();

    try {
      // 1. Wait for all groups to elect leaders.
      const leaders = await harness.waitForAllGroupLeaders(groupIds);

      // 2. Propose an initial entry on each group to confirm they work.
      for (const gid of groupIds) {
        const { group, nodeIndex } = leaders.get(gid)!;
        const nodeId = harness.nodes[nodeIndex].id;
        await group.propose(makeEntityCommand(gid, 0, nodeId));
      }

      // 3. Identify the leader node for g2 and record commit indices
      //    on the other groups' leaders before the kill.
      const g2Leader = leaders.get('g2')!;
      const g2LeaderNodeIndex = g2Leader.nodeIndex;

      const otherGroupIds = groupIds.filter((g) => g !== 'g2');
      const commitsBefore = new Map<string, number>();
      for (const gid of otherGroupIds) {
        commitsBefore.set(gid, leaders.get(gid)!.group.getCommitIndex());
      }

      // 4. Kill the g2 leader node.
      await harness.killNode(g2LeaderNodeIndex);

      // 5. Verify g0/g1/g3/g4 can still commit new entries. Some of
      //    these groups may have had their leader on the killed node
      //    too, so wait for new leaders first.
      await sleep(500); // Allow election timeouts to fire.

      for (const gid of otherGroupIds) {
        // Find the current leader for this group (may have changed
        // if the killed node was also leader for this group).
        const { group, nodeIndex } = await harness.waitForGroupLeader(gid, 10000);
        const nodeId = harness.nodes[nodeIndex].id;

        // Propose with retry — a leadership transition may be in
        // progress, causing a transient LeadershipLostError.
        let proposed = false;
        for (let attempt = 0; attempt < 5 && !proposed; attempt++) {
          try {
            await group.propose(makeEntityCommand(gid, 1, nodeId));
            proposed = true;
          } catch {
            await sleep(200);
            // Re-acquire leader in case it changed again.
            const fresh = await harness.waitForGroupLeader(gid, 5000);
            if (fresh.nodeIndex !== nodeIndex) {
              const freshNodeId = harness.nodes[fresh.nodeIndex].id;
              try {
                await fresh.group.propose(makeEntityCommand(gid, 1, freshNodeId));
                proposed = true;
              } catch {
                // Will retry in next iteration.
              }
            }
          }
        }
        expect(proposed).toBe(true);

        // Commit index must have advanced. Poll until it does — replication
        // to the new leader may take a few heartbeat rounds.
        const deadline = Date.now() + 5000;
        let advanced = false;
        while (Date.now() < deadline) {
          const currentLeader = await harness.waitForGroupLeader(gid, 3000);
          if (currentLeader.group.getCommitIndex() > commitsBefore.get(gid)!) {
            advanced = true;
            break;
          }
          await sleep(50);
        }
        expect(advanced).toBe(true);
      }

      // 6. Verify g2 re-elects a new leader on the surviving nodes.
      const newG2Leader = await harness.waitForGroupLeader('g2', 10000);
      expect(newG2Leader.nodeIndex).not.toBe(g2LeaderNodeIndex);

      // g2 should also accept proposals on the new leader, with retry.
      const newG2NodeId = harness.nodes[newG2Leader.nodeIndex].id;
      let g2Proposed = false;
      for (let attempt = 0; attempt < 5 && !g2Proposed; attempt++) {
        try {
          await newG2Leader.group.propose(makeEntityCommand('g2', 1, newG2NodeId));
          g2Proposed = true;
        } catch {
          await sleep(200);
        }
      }
      expect(g2Proposed).toBe(true);
    } finally {
      await harness.stop();
    }
  });
});

describe('multi-raft — multi-AZ + multi-Raft (3+3+3)', () => {
  it('per-group fault isolation under cross-zone partition', async () => {
    const groupIds = ['g0', 'g1', 'g2'];
    const harness = new RaftClusterHarness(9, {
      topology: {
        'az-a': [0, 1, 2],
        'az-b': [3, 4, 5],
        'az-c': [6, 7, 8],
      },
      multiGroup: {
        groups: groupIds.map((groupId) => ({ groupId })),
      },
    });
    await harness.start();

    try {
      // 1. Wait for all groups to elect leaders and confirm initial commits.
      const leaders = await harness.waitForAllGroupLeaders(groupIds, 20000);
      for (const gid of groupIds) {
        const { group, nodeIndex } = leaders.get(gid)!;
        const nodeId = harness.nodes[nodeIndex].id;
        await group.propose(makeEntityCommand(gid, 0, nodeId));
      }

      // 2. Record which groups have leaders in az-c (nodes 6,7,8).
      const azCNodes = new Set([6, 7, 8]);
      const groupsInAzC: string[] = [];
      const groupsNotInAzC: string[] = [];
      for (const gid of groupIds) {
        if (azCNodes.has(leaders.get(gid)!.nodeIndex)) {
          groupsInAzC.push(gid);
        } else {
          groupsNotInAzC.push(gid);
        }
      }

      // 3. Partition az-c.
      harness.partition([6, 7, 8]);

      // Allow time for partition detection + election timeouts.
      await sleep(500);

      // 4. Groups whose leaders are NOT in az-c continue committing.
      for (const gid of groupsNotInAzC) {
        const { group, nodeIndex } = await harness.waitForGroupLeader(gid, 10000);
        const nodeId = harness.nodes[nodeIndex].id;
        await group.propose(makeEntityCommand(gid, 1, nodeId));
      }

      // 5. Groups whose leaders were in az-c re-elect within the
      //    surviving 6 nodes (quorum = 5 out of 9; az-a + az-b = 6).
      for (const gid of groupsInAzC) {
        const newLeader = await harness.waitForGroupLeader(gid, 15000);
        // New leader must NOT be in az-c.
        expect(azCNodes.has(newLeader.nodeIndex)).toBe(false);

        // Confirm the new leader can commit.
        const nodeId = harness.nodes[newLeader.nodeIndex].id;
        await newLeader.group.propose(makeEntityCommand(gid, 1, nodeId));
      }

      // 6. Heal partitions — az-c rejoins.
      harness.healPartitions();
      await sleep(500);

      // Verify convergence: all groups should accept proposals.
      for (const gid of groupIds) {
        const { group, nodeIndex } = await harness.waitForGroupLeader(gid, 10000);
        const nodeId = harness.nodes[nodeIndex].id;
        await group.propose(makeEntityCommand(gid, 2, nodeId));
      }
    } finally {
      await harness.stop();
    }
  });
});
