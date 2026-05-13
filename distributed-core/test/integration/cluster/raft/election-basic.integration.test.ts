import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';

describe('Raft leader election (basic)', () => {
  jest.setTimeout(30_000);

  // ---------------------------------------------------------------------------
  // 1-3: 3-node cluster — election, term, re-election
  // ---------------------------------------------------------------------------
  describe('3-node cluster', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(3);
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('elects exactly one leader with two followers', async () => {
      await harness.waitForConsensus(10_000);

      const leaders = [0, 1, 2].filter((i) =>
        harness.getNode(i).raftNode.isLeader(),
      );
      const followers = harness.getFollowers();

      expect(leaders).toHaveLength(1);
      expect(followers).toHaveLength(2);

      // All nodes agree on who the leader is.
      const leaderId = harness.getNode(leaders[0]).id;
      for (let i = 0; i < 3; i++) {
        const node = harness.getNode(i);
        if (node.raftNode.isLeader()) {
          expect(node.id).toBe(leaderId);
        } else {
          expect(node.raftNode.getLeaderId()).toBe(leaderId);
        }
      }
    });

    it('leader has term >= 1', async () => {
      const leader = await harness.waitForLeader(10_000);
      expect(leader.raftNode.getCurrentTerm()).toBeGreaterThanOrEqual(1);
    });

    let killedLeaderIndex: number;
    let oldLeaderTerm: number;

    it('killing the leader triggers a re-election', async () => {
      const leader = await harness.waitForLeader(10_000);
      const oldLeaderId = leader.id;
      oldLeaderTerm = leader.raftNode.getCurrentTerm();

      // Determine the index of the current leader.
      killedLeaderIndex = [0, 1, 2].find(
        (i) => harness.getNode(i).id === oldLeaderId,
      )!;

      await harness.killNode(killedLeaderIndex);

      // Wait for a new leader among the survivors.
      const newLeader = await harness.waitForLeader(10_000);
      expect(newLeader.id).not.toBe(oldLeaderId);
    });

    it('new leader has a strictly higher term', async () => {
      const newLeader = await harness.waitForLeader(10_000);
      expect(newLeader.raftNode.getCurrentTerm()).toBeGreaterThan(oldLeaderTerm);
    });

    it('restarted node becomes a follower', async () => {
      await harness.restartNode(killedLeaderIndex);

      // Wait for the restarted node to recognise the current leader.
      const deadline = Date.now() + 10_000;
      const restartedNode = harness.getNode(killedLeaderIndex);
      while (Date.now() < deadline) {
        if (
          restartedNode.raftNode.getRole() === 'follower' &&
          restartedNode.raftNode.getLeaderId() !== null
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(restartedNode.raftNode.getRole()).toBe('follower');
    });
  });

  // ---------------------------------------------------------------------------
  // 4-5: 5-node cluster — minority / majority failure
  // ---------------------------------------------------------------------------
  describe('5-node cluster — minority failure', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(5);
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('killing a minority (2 nodes) still allows election', async () => {
      // Make sure there is an initial leader first.
      await harness.waitForLeader(10_000);

      // Kill 2 non-leader nodes (a minority).
      const leaderNode = harness.getLeader()!;
      const nonLeaderIndices = [0, 1, 2, 3, 4].filter(
        (i) => harness.getNode(i).id !== leaderNode.id,
      );

      await harness.killNode(nonLeaderIndices[0]);
      await harness.killNode(nonLeaderIndices[1]);

      // The remaining 3 nodes (majority) should still have / elect a leader.
      const leader = await harness.waitForLeader(10_000);
      expect(leader).toBeDefined();
      expect(leader.raftNode.isLeader()).toBe(true);
    });
  });

  describe('5-node cluster — majority failure', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(5);
      await harness.start();
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('killing a majority (3 nodes including leader) prevents election', async () => {
      const leader = await harness.waitForLeader(10_000);
      const leaderIndex = [0, 1, 2, 3, 4].find(
        (i) => harness.getNode(i).id === leader.id,
      )!;

      // Kill leader + 2 others = 3 nodes down (majority).
      const nonLeaderIndices = [0, 1, 2, 3, 4].filter(
        (i) => i !== leaderIndex,
      );

      await harness.killNode(leaderIndex);
      await harness.killNode(nonLeaderIndices[0]);
      await harness.killNode(nonLeaderIndices[1]);

      // Wait 2 seconds — no leader should emerge among the 2 survivors.
      await new Promise((r) => setTimeout(r, 2_000));

      const currentLeader = harness.getLeader();
      expect(currentLeader).toBeNull();
    });
  });
});
