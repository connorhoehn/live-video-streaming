/**
 * queue-worker — multi-AZ scenario test (P6)
 *
 * Validates the queue-worker workload (Class A: range-partitioned task
 * queue, at-least-once, FIFO within partition) in a 3+3+3 multi-AZ
 * topology.
 *
 * Scenarios:
 *   1. Queue partitions are distributed across zones via ZoneSpreadPlacement.
 *   2. Surviving partitions continue accepting tasks after a single-AZ failure.
 *   3. Partition assignment is deterministic across producers in different zones.
 *
 * The test exercises a synthetic queue-worker model layered onto the
 * `RaftClusterHarness` topology + `ZoneSpreadPlacement` primitive — it
 * verifies the multi-AZ contract for the queue-worker shape without
 * coupling to the example's in-process RangeCoordinator wiring (which
 * is not multi-AZ-aware in P6).
 */
import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';
import { ConsistentHashRing } from '../../../src/routing/ConsistentHashRing';
import { ZoneSpreadPlacement } from '../../../src/routing/ZoneSpreadPlacement';

jest.setTimeout(30_000);

const TOPOLOGY = {
  'az-a': [0, 1, 2],
  'az-b': [3, 4, 5],
  'az-c': [6, 7, 8],
};

const NUM_PARTITIONS = 24;
const REPLICATION_FACTOR = 3;

function partitionIds(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `task-partition-${i}`);
}

function buildRing(nodeIds: string[]): ConsistentHashRing {
  const ring = new ConsistentHashRing(100);
  for (const id of nodeIds) ring.addNode(id);
  return ring;
}

describe('queue-worker multi-AZ scenario (3+3+3)', () => {
  let harness: RaftClusterHarness;

  beforeAll(async () => {
    harness = new RaftClusterHarness(9, {
      topology: TOPOLOGY,
      electionTimeoutMinMs: 200,
      electionTimeoutMaxMs: 400,
      heartbeatIntervalMs: 50,
    });
    await harness.start();
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('3+3+3: queue partitions distributed across zones via ZoneSpreadPlacement', () => {
    const node = harness.getNode(0);
    const ring = buildRing(harness.nodes.map((n) => n.id));
    const placement = new ZoneSpreadPlacement(ring, node.zoneTopology!);

    let degraded = 0;
    const zoneCoverageHistogram = new Map<string, number>();
    for (const partitionId of partitionIds(NUM_PARTITIONS)) {
      const decision = placement.resolve(partitionId, REPLICATION_FACTOR);
      expect(decision.nodes).toHaveLength(REPLICATION_FACTOR);
      // Each task partition's replicas must cover 3 distinct zones.
      expect(new Set(decision.zones).size).toBe(REPLICATION_FACTOR);
      if (decision.degraded) degraded++;

      // Track how often each zone hosts the partition's primary replica.
      const primaryZone = decision.zones[0];
      zoneCoverageHistogram.set(
        primaryZone,
        (zoneCoverageHistogram.get(primaryZone) ?? 0) + 1,
      );
    }

    expect(degraded).toBe(0);
    // All three zones should host at least one primary partition (sanity).
    expect(zoneCoverageHistogram.size).toBe(3);
    for (const zone of ['az-a', 'az-b', 'az-c']) {
      expect(zoneCoverageHistogram.get(zone) ?? 0).toBeGreaterThan(0);
    }
  });

  it('single-AZ failure: surviving partitions continue accepting tasks', async () => {
    const ringBefore = buildRing(harness.nodes.map((n) => n.id));
    const topology = harness.getNode(0).zoneTopology!;
    const placementBefore = new ZoneSpreadPlacement(ringBefore, topology);

    // Partitions whose primary replica was in az-c — these are the ones
    // we expect to migrate to a surviving zone after az-c dies.
    const allPartitions = partitionIds(NUM_PARTITIONS);
    const azCPrimaries = allPartitions.filter(
      (p) => placementBefore.resolve(p, REPLICATION_FACTOR).zones[0] === 'az-c',
    );
    expect(azCPrimaries.length).toBeGreaterThan(0);

    // Kill all of az-c.
    const azCIndices = TOPOLOGY['az-c'];
    for (const idx of azCIndices) {
      await harness.killNode(idx);
    }

    // Build a new ring excluding the dead az-c nodes — this models what a
    // healthy producer would compute after observing the membership change.
    const survivingIds = harness.nodes
      .filter((_, i) => !azCIndices.includes(i))
      .map((n) => n.id);
    const ringAfter = buildRing(survivingIds);
    const placementAfter = new ZoneSpreadPlacement(ringAfter, topology);

    // Every partition still resolves to a non-empty replica set, and the
    // primary is in a surviving zone (az-a or az-b).
    for (const partitionId of allPartitions) {
      const decision = placementAfter.resolve(partitionId, REPLICATION_FACTOR);
      expect(decision.nodes.length).toBeGreaterThan(0);
      const primaryZone = decision.zones[0];
      expect(['az-a', 'az-b']).toContain(primaryZone);
      // The replica set draws from the surviving 6 nodes only.
      for (const replicaId of decision.nodes) {
        expect(survivingIds).toContain(replicaId);
      }
    }

    // With only 2 healthy zones, RF=3 must be flagged degraded for all
    // partitions (third replica falls back into a covered zone).
    for (const partitionId of allPartitions) {
      expect(placementAfter.resolve(partitionId, REPLICATION_FACTOR).degraded).toBe(true);
    }
  });

  it('deterministic partition assignment: producers in different zones agree on owner for a task ID', () => {
    // Build two independent placement instances using each node's local
    // ZoneTopology view — cross-zone producers must compute identical
    // ownership for the same task ID (no zone-local hashing skew).
    const allIds = harness.nodes.map((n) => n.id);
    const producerInAzA = harness.nodes.find((n) => n.zone === 'az-a')!;
    const producerInAzB = harness.nodes.find((n) => n.zone === 'az-b')!;

    const placementA = new ZoneSpreadPlacement(buildRing(allIds), producerInAzA.zoneTopology!);
    const placementB = new ZoneSpreadPlacement(buildRing(allIds), producerInAzB.zoneTopology!);

    for (const partitionId of partitionIds(NUM_PARTITIONS)) {
      const a = placementA.resolve(partitionId, REPLICATION_FACTOR);
      const b = placementB.resolve(partitionId, REPLICATION_FACTOR);
      expect(a.nodes).toEqual(b.nodes);
      expect(a.zones).toEqual(b.zones);
    }
  });
});
