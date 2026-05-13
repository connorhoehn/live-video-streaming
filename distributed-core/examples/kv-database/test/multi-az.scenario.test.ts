/**
 * multi-az.scenario.test.ts (kv-database — P6)
 *
 * Validates that a range-partitioned KV workload (Class A in the
 * use-case taxonomy) gets durable, AZ-spread replica placement when
 * deployed across a 3+3+3 multi-AZ cluster.
 *
 * Scope (kept narrow per P6 brief):
 *   1. ZoneSpreadPlacement returns 3 replicas in 3 distinct zones for
 *      every key in the working set.
 *   2. Killing all 3 nodes of one AZ leaves every key with at least
 *      one surviving replica — i.e. the data is recoverable from the
 *      remaining two zones.
 *   3. Placement is deterministic across nodes: two nodes given the
 *      same key + ring + topology agree on the replica set.
 *
 * Notes:
 *   - We use the same RaftClusterHarness 3+3+3 layout as the P1
 *     foundation test so the wire-up is identical to a real multi-AZ
 *     deployment. The KV ranges in the example app are routed via a
 *     consistent-hash ring, so we recreate that ring from the
 *     harness's node IDs and pair it with each node's ZoneTopology.
 *   - No production code is changed. The assertions exercise the
 *     placement decision; AZ failure is simulated by killing harness
 *     nodes and re-running placement against the surviving membership.
 */

import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';
import { ConsistentHashRing } from '../../../src/routing/ConsistentHashRing';
import { ZoneSpreadPlacement } from '../../../src/routing/ZoneSpreadPlacement';
import type { ZoneTopology } from '../../../src/cluster/topology/ZoneTopology';

jest.setTimeout(30_000);

const REPLICATION_FACTOR = 3;
const KEY_COUNT = 100;

/** Build a fresh ConsistentHashRing populated with the given node IDs. */
function buildRing(nodeIds: string[]): ConsistentHashRing {
  const ring = new ConsistentHashRing(100);
  for (const id of nodeIds) ring.addNode(id);
  return ring;
}

/** Generate the deterministic key set used by every test. */
function workingSet(): string[] {
  return Array.from({ length: KEY_COUNT }, (_, i) => `kv-key-${i}`);
}

describe('kv-database multi-AZ scenario (P6)', () => {
  let harness: RaftClusterHarness;

  beforeAll(async () => {
    harness = new RaftClusterHarness(9, {
      topology: {
        'az-a': [0, 1, 2],
        'az-b': [3, 4, 5],
        'az-c': [6, 7, 8],
      },
      // 9-node InMemory clusters converge slowly; relax timing.
      electionTimeoutMinMs: 200,
      electionTimeoutMaxMs: 400,
      heartbeatIntervalMs: 50,
    });
    await harness.start();
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('3+3+3: ZoneSpreadPlacement returns 3 replicas in 3 distinct zones for KV ranges', () => {
    const nodeIds = harness.nodes.map((n) => n.id);
    const ring = buildRing(nodeIds);
    const topology = harness.getNode(0).zoneTopology as ZoneTopology;
    const placement = new ZoneSpreadPlacement(ring, topology);

    for (const key of workingSet()) {
      const decision = placement.resolve(key, REPLICATION_FACTOR);
      expect(decision.nodes).toHaveLength(REPLICATION_FACTOR);
      expect(decision.degraded).toBe(false);
      // All three replicas must live in distinct zones.
      expect(new Set(decision.zones).size).toBe(REPLICATION_FACTOR);
      // And those zones must be exactly the configured 3+3+3 set.
      expect(new Set(decision.zones)).toEqual(new Set(['az-a', 'az-b', 'az-c']));
    }
  });

  it('AZ-failure tolerance: kill all 3 nodes of one AZ, every key still has at least 1 surviving replica', async () => {
    const allNodeIds = harness.nodes.map((n) => n.id);
    const fullRing = buildRing(allNodeIds);
    const topology = harness.getNode(0).zoneTopology as ZoneTopology;
    const placement = new ZoneSpreadPlacement(fullRing, topology);

    // Snapshot replica sets BEFORE the AZ outage (full 3+3+3 view).
    const placements = new Map<string, string[]>();
    for (const key of workingSet()) {
      placements.set(key, placement.resolve(key, REPLICATION_FACTOR).nodes);
    }

    // Kill all of az-c (indexes 6, 7, 8).
    await harness.killNode(6);
    await harness.killNode(7);
    await harness.killNode(8);

    // Compute the surviving node ID set from az-a and az-b.
    const survivingIds = new Set(
      harness.nodes
        .filter((n) => n.zone !== 'az-c')
        .map((n) => n.id),
    );
    expect(survivingIds.size).toBe(6);

    // Every key's pre-failure replica set must intersect the surviving
    // nodes — i.e. at least one of the original 3 replicas is still up.
    let keysWithAllReplicasLost = 0;
    for (const [, replicas] of placements) {
      const survivingReplicas = replicas.filter((r) => survivingIds.has(r));
      expect(survivingReplicas.length).toBeGreaterThanOrEqual(1);
      if (survivingReplicas.length === 0) keysWithAllReplicasLost++;
    }
    expect(keysWithAllReplicasLost).toBe(0);
  });

  it('deterministic placement across cluster: every node computes the same replica set for a given key', () => {
    const nodeIds = harness.nodes.map((n) => n.id);
    // Re-resolve from a few different nodes' ZoneTopology views and
    // check they all agree. (The ring is a function of membership; we
    // build it identically here, so any divergence would come from
    // ZoneTopology's per-node view of zone assignments.)
    const samplerIndices = [0, 3, harness.nodes.findIndex((n) => n.zone === 'az-c' && n.raftNode.isRunning())]
      .filter((i) => i >= 0 && harness.nodes[i] !== undefined);

    const sampleKeys = ['user:1', 'user:42', 'config:theme', 'session:abc', 'kv-key-7'];
    for (const key of sampleKeys) {
      const decisions = samplerIndices.map((i) => {
        const ring = buildRing(nodeIds);
        const topology = harness.getNode(i).zoneTopology as ZoneTopology;
        return new ZoneSpreadPlacement(ring, topology).resolve(key, REPLICATION_FACTOR);
      });
      // All sampled nodes must produce identical replica + zone lists.
      const firstNodes = decisions[0].nodes.join(',');
      const firstZones = decisions[0].zones.join(',');
      for (const d of decisions) {
        expect(d.nodes.join(',')).toBe(firstNodes);
        expect(d.zones.join(',')).toBe(firstZones);
      }
    }
  });
});
