/**
 * multi-az.scenario.test.ts — cluster-collab-raft (P6)
 *
 * Class B workload (strong consistency via Raft) under a 5-node 2+2+1
 * multi-AZ layout. The Raft canonical layout for 3 zones is 2+2+1: any
 * single-AZ failure leaves a majority of 3 of 5 alive, which is enough
 * to keep electing leaders and committing writes. Losing the 2-node az-a
 * or az-b leaves 3 nodes (still a majority); losing the 1-node az-c
 * leaves 4 nodes (also a majority). 4+1+0 layouts are deliberately not
 * tested — they violate the rule from `01-use-cases.md`.
 *
 * Scenarios:
 *   1. Bring up 2+2+1, elect a leader, commit writes visible across zones
 *   2. Partition the 1-node az-c: 4-node az-a+az-b majority continues writing
 *   3. Heal partition: az-c node catches up via Raft log replication
 */
import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';

jest.setTimeout(30_000);

const TOPOLOGY_2_2_1 = {
  'az-a': [0, 1],
  'az-b': [2, 3],
  'az-c': [4],
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('cluster-collab-raft multi-AZ scenario (2+2+1)', () => {
  let harness: RaftClusterHarness;

  beforeEach(async () => {
    harness = new RaftClusterHarness(5, {
      topology: TOPOLOGY_2_2_1,
      // Slightly relaxed timing — 5 nodes converge slower than 3 and we want
      // to avoid spurious elections during partition transitions.
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
      heartbeatIntervalMs: 50,
    });
    await harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  it('5-node 2+2+1: leader elected, writes commit across all zones', async () => {
    const leader = await harness.waitForLeader(10_000);
    expect(leader).toBeDefined();
    expect(leader.zone).toMatch(/^az-(a|b|c)$/);

    // Confirm zones are configured as expected.
    const zonesByIndex = harness.nodes.map((n) => n.zone);
    expect(zonesByIndex).toEqual(['az-a', 'az-a', 'az-b', 'az-b', 'az-c']);

    // Commit a few entities through the leader.
    await leader.registry.proposeEntity('counter-a', { count: 0 });
    await leader.registry.proposeEntity('counter-b', { count: 0 });

    // Wait for entities to be visible on all 5 nodes (one in each zone).
    for (let i = 0; i < harness.nodes.length; i++) {
      await harness.waitForEntity(i, 'counter-a', 5_000);
      await harness.waitForEntity(i, 'counter-b', 5_000);
    }

    // Sanity: every zone (including the lone az-c node) saw the writes.
    const azCNode = harness.getNode(4);
    expect(azCNode.zone).toBe('az-c');
    expect(azCNode.registry.getEntity('counter-a')).not.toBeNull();
    expect(azCNode.registry.getEntity('counter-b')).not.toBeNull();
  });

  it('partition the 1-node az-c: majority of 4 in az-a+az-b continues writing', async () => {
    await harness.waitForLeader(10_000);

    // Isolate az-c (node 4) from az-a+az-b. The 4-node majority must keep a
    // leader and continue committing — losing 1 of 5 still leaves quorum (3).
    harness.partition([4]);

    // If the leader was the az-c node, the majority will elect a new one
    // within a couple of election timeouts. Wait for a leader on the
    // majority side specifically.
    const majorityLeader = await harness.waitForLeaderExcluding([4], 10_000);
    expect([0, 1, 2, 3]).toContain(harness.nodes.indexOf(majorityLeader));
    expect(majorityLeader.zone === 'az-a' || majorityLeader.zone === 'az-b').toBe(true);

    // Majority continues committing writes.
    await majorityLeader.registry.proposeEntity('majority-write-1', { ts: Date.now() });
    await majorityLeader.registry.proposeEntity('majority-write-2', { ts: Date.now() });

    // All majority nodes (az-a + az-b) eventually see the writes.
    for (const idx of [0, 1, 2, 3]) {
      await harness.waitForEntity(idx, 'majority-write-1', 5_000);
      await harness.waitForEntity(idx, 'majority-write-2', 5_000);
    }

    // Minority az-c node must NOT see the writes while partitioned.
    // (It can't reach the leader; replication is blocked by the partition.)
    await sleep(500);
    const azCNode = harness.getNode(4);
    expect(azCNode.registry.getEntity('majority-write-1')).toBeNull();
    expect(azCNode.registry.getEntity('majority-write-2')).toBeNull();
  });

  it('after partition heal: az-c node catches up via log replication', async () => {
    await harness.waitForLeader(10_000);

    // Isolate az-c, commit writes only to the majority.
    harness.partition([4]);
    const majorityLeader = await harness.waitForLeaderExcluding([4], 10_000);

    await majorityLeader.registry.proposeEntity('catchup-entity', { phase: 'pre-heal' });

    // Confirm the partitioned az-c node has not seen the entry.
    const azCNode = harness.getNode(4);
    expect(azCNode.registry.getEntity('catchup-entity')).toBeNull();

    // Heal the partition. Raft replication on the leader will discover that
    // the az-c node is behind via AppendEntries probing and ship missing log
    // entries. The state machine on az-c then applies them.
    harness.healPartitions();

    // Allow time for heartbeats to resume and AppendEntries to catch up the
    // follower. waitForEntity polls the state machine directly.
    await harness.waitForEntity(4, 'catchup-entity', 10_000);
    expect(azCNode.registry.getEntity('catchup-entity')).not.toBeNull();
  });
});
