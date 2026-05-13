/**
 * Multi-AZ end-to-end integration test (Wave 4 / P6).
 *
 * Exercises P1+P2+P3+P4+P5 together against a 3+3+3 RaftClusterHarness:
 *   - P1: ZoneTopology service correctly resolves zones across the cluster
 *   - P3a: ZoneSpreadPlacement returns replicas in distinct zones
 *   - P3b: ZoneQuorumPolicy decisions are correct under zone partitions
 *   - P4a: zone-aware Raft replication is in effect (cross-zone batching)
 *   - P5:  bounded-staleness follower reads work and respect the staleness
 *          contract under partition
 *
 * This is the canonical "the multi-AZ design holds together" smoke test.
 * Per-app scenario tests (cluster-collab, live-video, etc.) live with
 * each example and exercise app-layer behavior; this test exercises the
 * library substrate.
 */

import path from 'path';
import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { ConsistentHashRing } from '../../../../src/routing/ConsistentHashRing';
import { ZoneSpreadPlacement } from '../../../../src/routing/ZoneSpreadPlacement';
import { ZoneQuorumPolicy } from '../../../../src/cluster/quorum/ZoneQuorumPolicy';
import { InMemoryAdapter } from '../../../../src/transport/adapters/InMemoryAdapter';

jest.setTimeout(30_000);

// 3+3+3 layout — the canonical production topology.
const LAYOUT = {
  'az-a': [0, 1, 2],
  'az-b': [3, 4, 5],
  'az-c': [6, 7, 8],
};

const FAST_OPTS = {
  electionTimeoutMinMs: 100,
  electionTimeoutMaxMs: 200,
  heartbeatIntervalMs: 30,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Multi-AZ end-to-end (P1 + P3 + P4 + P5)', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    if (harness) {
      harness.healPartitions();
      await harness.stop();
    }
  });

  // -------------------------------------------------------------------------
  // P1 sanity: ZoneTopology resolves correctly across the cluster
  // -------------------------------------------------------------------------
  it('P1: every node resolves zones consistently across the cluster', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();

    // Each node's local zone matches the layout.
    expect(harness.nodes[0].zoneTopology!.getLocalZone()).toBe('az-a');
    expect(harness.nodes[3].zoneTopology!.getLocalZone()).toBe('az-b');
    expect(harness.nodes[6].zoneTopology!.getLocalZone()).toBe('az-c');

    // Every node sees all 3 zones.
    for (const node of harness.nodes) {
      const zones = node.zoneTopology!.getAllZones().sort();
      expect(zones).toEqual(['az-a', 'az-b', 'az-c']);
      expect(node.zoneTopology!.getMinZonesForQuorum()).toBe(2);
    }

    // Cross-zone resolution works after gossip convergence.
    await sleep(500);
    for (const node of harness.nodes) {
      // Node 0 (az-a) → resolved zone is az-a from any node's view.
      expect(node.zoneTopology!.getZoneFor('raft-node-0')).toBe('az-a');
      expect(node.zoneTopology!.getZoneFor('raft-node-5')).toBe('az-b');
      expect(node.zoneTopology!.getZoneFor('raft-node-8')).toBe('az-c');
    }
  });

  // -------------------------------------------------------------------------
  // P3a: ZoneSpreadPlacement returns replicas in distinct zones
  // -------------------------------------------------------------------------
  it('P3a: ZoneSpreadPlacement returns 3 replicas in 3 distinct zones', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();
    await sleep(500); // converge

    const ring = new ConsistentHashRing(100);
    for (const node of harness.nodes) ring.addNode(node.id);

    const topology = harness.nodes[0].zoneTopology!;
    const placement = new ZoneSpreadPlacement(ring, topology);

    // Verify 100 different keys all spread across 3 distinct zones.
    for (let i = 0; i < 100; i++) {
      const decision = placement.resolve(`entity-${i}`, 3);
      expect(decision.nodes).toHaveLength(3);
      expect(new Set(decision.zones).size).toBe(3);
      expect(decision.degraded).toBe(false);
    }
  });

  // -------------------------------------------------------------------------
  // P3b: ZoneQuorumPolicy correctly evaluates partition scenarios
  // -------------------------------------------------------------------------
  it('P3b: majority-zones rejects single-zone-only ack sets', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();
    await sleep(500);

    const topology = harness.nodes[0].zoneTopology!;
    const policy = new ZoneQuorumPolicy(topology, 'majority-zones');

    // Self in az-a; acks only from other az-a nodes → still 1 zone.
    const singleZoneDecision = policy.evaluate(
      ['raft-node-1', 'raft-node-2'],
      9,
      /* selfIncluded */ true,
    );
    expect(singleZoneDecision.satisfied).toBe(false);
    expect(singleZoneDecision.ackedZones).toEqual(['az-a']);

    // Self in az-a + 1 ack from az-b → 2 zones, threshold met.
    const twoZoneDecision = policy.evaluate(
      ['raft-node-3'],
      9,
      true,
    );
    expect(twoZoneDecision.satisfied).toBe(true);
    expect(twoZoneDecision.ackedZones.sort()).toEqual(['az-a', 'az-b']);
  });

  // -------------------------------------------------------------------------
  // P4a: zone-aware Raft replication continues working under load
  // -------------------------------------------------------------------------
  it('P4a: 9-node 3+3+3 cluster commits writes across all zones', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();
    const leader = await harness.waitForLeader(10_000);

    // Write 5 entities through the leader.
    for (let i = 0; i < 5; i++) {
      await leader.registry.proposeEntity(`e2e-entity-${i}`, { iteration: i });
    }

    // All 9 nodes (across 3 AZs) should converge.
    for (let n = 0; n < 9; n++) {
      for (let i = 0; i < 5; i++) {
        await harness.waitForEntity(n, `e2e-entity-${i}`, 5_000);
      }
    }
  });

  // -------------------------------------------------------------------------
  // P5: bounded-staleness reads work on healthy followers
  // -------------------------------------------------------------------------
  it('P5: readLocal on a healthy follower returns fresh state', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();
    const leader = await harness.waitForLeader(10_000);
    const leaderIdx = harness.nodes.indexOf(leader);

    await leader.registry.proposeEntity('readlocal-1', { kind: 'test' });

    // Generous propagation window — 9-node cross-AZ replication can take
    // longer than typical 3-node tests.
    for (let i = 0; i < 9; i++) {
      await harness.waitForEntity(i, 'readlocal-1', 10_000);
    }

    // Pick a non-leader follower in the SAME zone as the leader so reads
    // are fast and we don't race a leader change.
    const leaderZone = harness.nodes[leaderIdx].zone!;
    const followerIdx = harness.nodes.findIndex(
      (n, i) => i !== leaderIdx && n.zone === leaderZone,
    );
    expect(followerIdx).toBeGreaterThanOrEqual(0);
    const follower = harness.nodes[followerIdx];
    expect(follower.raftNode.isLeader()).toBe(false);

    // Bounded read with generous staleness — should succeed without falling back.
    const record = await follower.registry.readLocal('readlocal-1', {
      maxStalenessMs: 5_000,
      fallbackToLeader: true,
    });
    expect(record).not.toBeNull();
    expect(record!.entityId).toBe('readlocal-1');
  });

  // -------------------------------------------------------------------------
  // P5: stale follower throws NotFreshEnoughError when fallback is disabled
  // -------------------------------------------------------------------------
  it('P5: readLocal with fallbackToLeader=false rejects when stale', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();
    const leader = await harness.waitForLeader(10_000);
    const leaderIdx = harness.nodes.indexOf(leader);

    await leader.registry.proposeEntity('readlocal-2', { kind: 'test' });
    for (let i = 0; i < 9; i++) {
      await harness.waitForEntity(i, 'readlocal-2', 10_000);
    }

    const leaderZone = harness.nodes[leaderIdx].zone!;
    const followerIdx = harness.nodes.findIndex(
      (n, i) => i !== leaderIdx && n.zone === leaderZone,
    );
    const follower = harness.nodes[followerIdx];

    // Partition the follower from EVERY other node so it cannot win an
    // election (no quorum reachable) and stays a follower indefinitely.
    // Without this, a single-pair partition would let the follower run
    // and win an election against the rest of the cluster.
    for (const other of harness.nodes) {
      if (other.id === follower.id) continue;
      InMemoryAdapter.addPartition(follower.id, other.id);
    }

    // Wait long enough that the follower's heartbeat record ages past
    // the bound and CheckQuorum doesn't promote it (no peers reachable
    // means it can't even start a successful election).
    await sleep(700);

    // Sanity: the partitioned follower must not have promoted itself.
    expect(follower.raftNode.isLeader()).toBe(false);

    // With maxStalenessMs=100 and 700ms gap, freshness check refuses.
    await expect(
      follower.registry.readLocal('readlocal-2', {
        maxStalenessMs: 100,
        fallbackToLeader: false,
      }),
    ).rejects.toThrow(/not-fresh-enough|NotFreshEnoughError|Bounded-staleness read refused/);
  });

  // -------------------------------------------------------------------------
  // Single-AZ failure: cluster keeps writing
  // -------------------------------------------------------------------------
  it('survives single-AZ loss: writes continue with 6/9 majority', async () => {
    harness = new RaftClusterHarness(9, { ...FAST_OPTS, topology: LAYOUT });
    await harness.start();
    const leader = await harness.waitForLeader(10_000);
    const leaderIdx = harness.nodes.indexOf(leader);

    // Pick the AZ that does NOT contain the leader to partition off.
    const leaderZone = harness.nodes[leaderIdx].zone;
    const targetZone = ['az-a', 'az-b', 'az-c'].find((z) => z !== leaderZone)!;
    const targetIndices = LAYOUT[targetZone as keyof typeof LAYOUT];

    // Partition all nodes in the target AZ from everyone else.
    harness.partition(targetIndices);

    // Wait for the cluster to stabilize after partition.
    await sleep(1000);

    // Find the (possibly new) leader on the surviving 6-node majority.
    const survivingLeader = await harness.waitForLeaderExcluding(targetIndices, 10_000);

    // Write should succeed via the surviving majority.
    await survivingLeader.registry.proposeEntity('survive-az-loss', { kind: 'test' });

    // All surviving nodes (6 of 9) see the entity.
    for (let i = 0; i < 9; i++) {
      if (targetIndices.includes(i)) continue; // partitioned away
      await harness.waitForEntity(i, 'survive-az-loss', 5_000);
    }
  });
});
