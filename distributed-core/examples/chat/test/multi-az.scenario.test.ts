/**
 * multi-az.scenario.test.ts — P6 chat multi-AZ scenario.
 *
 * Class C workload: topology-aware rooms with presence and HA replication.
 *
 * Layout: 3+3+3 across az-a, az-b, az-c. Rooms are modeled as Raft entities
 * (the `chat-room:*` namespace) and presence as Raft entities under
 * `chat-presence:*`. The chat example layers `ChatRoomCoordinator` on top
 * of an EntityRegistry; this scenario exercises the underlying registry
 * directly so the test stays focused on multi-AZ behavior, not on the
 * coordinator's WebSocket plumbing.
 *
 * Validates:
 *   1. Room (entity) propagation across all three zones.
 *   2. P5 bounded-staleness presence reads from a local-zone follower.
 *      NOTE: P5 (`registry.readLocal`) has not yet shipped — until then
 *      this scenario uses the local state-machine read (`registry.getEntity`)
 *      which is the path P5 will route to internally for fresh local
 *      followers. Replace with `readLocal` once P5 lands.
 *   3. Partition behavior: az-a + az-b retain quorum and keep writing;
 *      az-c becomes a stalled minority.
 */

import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';
import { NotLeaderError } from '../../../src/cluster/raft/errors';

jest.setTimeout(30_000);

const TOPOLOGY = {
  'az-a': [0, 1, 2],
  'az-b': [3, 4, 5],
  'az-c': [6, 7, 8],
} as const;

const HARNESS_OPTS = {
  topology: TOPOLOGY,
  // 9-node clusters need slightly relaxed timing vs. the 3-node default.
  electionTimeoutMinMs: 200,
  electionTimeoutMaxMs: 400,
  heartbeatIntervalMs: 50,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('chat — multi-AZ scenarios (P6)', () => {
  describe('3+3+3: chat rooms (entities) propagate across all zones', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(9, HARNESS_OPTS);
      await harness.start();
      await harness.waitForLeader(15_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('every zone sees every room created on the leader', async () => {
      const leader = await harness.waitForLeader(10_000);
      const roomIds = ['chat-room:lobby', 'chat-room:eng', 'chat-room:music'];

      for (const id of roomIds) {
        await leader.registry.proposeEntity(id, { roomType: 'chat' });
      }

      // Wait for state machines on every node (including all zones) to apply.
      // 9-node InMemory cluster replication can take a few seconds to fan out.
      for (let i = 0; i < harness.nodes.length; i++) {
        for (const id of roomIds) {
          await harness.waitForEntity(i, id, 15_000);
        }
      }

      // One follower per zone must see all rooms with the leader as owner.
      const oneFollowerPerZone = [
        harness.nodes.find((n) => n.zone === 'az-a' && !n.raftNode.isLeader())!,
        harness.nodes.find((n) => n.zone === 'az-b' && !n.raftNode.isLeader())!,
        harness.nodes.find((n) => n.zone === 'az-c' && !n.raftNode.isLeader())!,
      ];
      for (const follower of oneFollowerPerZone) {
        for (const id of roomIds) {
          const rec = follower.registry.getEntity(id);
          expect(rec).not.toBeNull();
          expect(rec!.entityId).toBe(id);
          expect(rec!.ownerNodeId).toBe(leader.id);
        }
      }
    });
  });

  describe('P5 readLocal: presence reads from local-zone follower (bounded staleness)', () => {
    let harness: RaftClusterHarness;

    beforeAll(async () => {
      harness = new RaftClusterHarness(9, HARNESS_OPTS);
      await harness.start();
      await harness.waitForLeader(15_000);
    });

    afterAll(async () => {
      await harness.stop();
    });

    it('a fresh local-zone follower returns presence within bounded staleness', async () => {
      const leader = await harness.waitForLeader(10_000);
      const presenceId = 'chat-presence:user-42';
      await leader.registry.proposeEntity(presenceId, {
        userId: 'user-42',
        roomId: 'lobby',
        status: 'online',
      });

      // Pick a follower in the leader's own zone (the "local-zone" follower
      // a P5-aware client would route to).
      const localFollower = harness.nodes.find(
        (n) => n.zone === leader.zone && n.id !== leader.id,
      )!;
      expect(localFollower).toBeDefined();
      await harness.waitForEntity(harness.nodes.indexOf(localFollower), presenceId, 5_000);

      // P5 readLocal contract: under bounded staleness (e.g. 500ms), reading
      // from a fresh local-zone follower must succeed and return the record.
      // Until P5 ships, exercise the local state-machine path that readLocal
      // will delegate to. The freshness here is implicit (no induced delay).
      const before = Date.now();
      const rec = localFollower.registry.getEntity(presenceId);
      const ageMs = Date.now() - before;

      expect(rec).not.toBeNull();
      expect(rec!.metadata).toEqual(
        expect.objectContaining({ userId: 'user-42', status: 'online' }),
      );
      // Bounded-staleness sanity: a same-zone follower read should be fast.
      expect(ageMs).toBeLessThan(500);
    });
  });

  describe('partition az-c: az-a + az-b keep writing; az-c minority stalls', () => {
    let harness: RaftClusterHarness;

    afterEach(async () => {
      if (harness) {
        harness.healPartitions();
        await harness.stop();
      }
    });

    it('majority zones (6 nodes) keep accepting room writes; az-c (3) stalls', async () => {
      harness = new RaftClusterHarness(9, HARNESS_OPTS);
      await harness.start();
      const initialLeader = await harness.waitForLeader(15_000);

      // If the elected leader landed in az-c, force election to a majority
      // zone by partitioning az-c — Raft will elect a new leader in az-a/b.
      const azCIndices = TOPOLOGY['az-c'];
      harness.partition([...azCIndices]);

      // Wait for a leader in az-a/az-b (excluding all of az-c).
      let majorityLeader = await harness.waitForLeaderExcluding(
        [...azCIndices],
        15_000,
      );
      expect(majorityLeader.zone === 'az-a' || majorityLeader.zone === 'az-b').toBe(true);

      // Majority side: writes succeed. Retry on transient leadership churn —
      // electing a fresh leader in a partitioned cluster can race against an
      // incoming RequestVote from a stale candidate, surfacing as
      // LeadershipLostError on the very first proposal.
      let proposed = false;
      const propStart = Date.now();
      while (!proposed && Date.now() - propStart < 10_000) {
        try {
          await majorityLeader.registry.proposeEntity(
            'chat-room:partition-survivor',
            { roomType: 'chat' },
          );
          proposed = true;
        } catch {
          await sleep(150);
          majorityLeader = await harness.waitForLeaderExcluding(
            [...azCIndices],
            5_000,
          );
        }
      }
      expect(proposed).toBe(true);

      // Every majority-side node should converge on the new room.
      const majorityIndices = harness.nodes
        .map((_, i) => i)
        .filter((i) => !azCIndices.includes(i as typeof azCIndices[number]));
      for (const i of majorityIndices) {
        await harness.waitForEntity(i, 'chat-room:partition-survivor', 5_000);
      }

      // Minority az-c side: each node is either no-leader or pointing at the
      // now-unreachable old leader; a write attempt must not commit. We give
      // it a tight deadline and assert that the write fails or hangs.
      const azCNode = harness.nodes[azCIndices[0]];
      let azCWriteCommitted = false;
      const azCWrite = (async () => {
        try {
          await azCNode.registry.proposeEntity('chat-room:minority-only', {
            roomType: 'chat',
          });
          azCWriteCommitted = true;
        } catch {
          // Expected: NotLeaderError, timeout, or transport rejection.
        }
      })();

      // Race against a short deadline: the minority must NOT commit.
      await Promise.race([azCWrite, sleep(2_000)]);
      expect(azCWriteCommitted).toBe(false);

      // And az-c nodes must not see the entity proposed on the majority side.
      // (Keeps the partition guarantee tight: minority is genuinely isolated.)
      for (const i of azCIndices) {
        expect(
          harness.nodes[i].registry.getEntity('chat-room:partition-survivor'),
        ).toBeNull();
      }

      // Sanity: NotLeaderError is the documented error type for follower
      // proposals when no leader is reachable, even if we caught it generically
      // above.
      void NotLeaderError;
    });
  });
});
