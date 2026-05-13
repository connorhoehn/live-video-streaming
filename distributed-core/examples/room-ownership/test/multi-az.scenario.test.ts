/**
 * multi-az.scenario.test.ts — P6 multi-AZ scenario for `room-ownership`.
 *
 * Class A workload (CRDT-backed exclusive room ownership, partition-safe via
 * tombstones). This scenario validates the two surfaces room-ownership leans
 * on in a 3+3+3 deployment:
 *
 *   1. ZoneSpreadPlacement (P3) — every room's replicas land in 3 distinct AZs,
 *      so a single AZ failure cannot lose all replicas of any room.
 *   2. CrdtEntityRegistry zone-aware tombstone TTL (P4b) — tombstones authored
 *      by a peer in a different zone are retained longer than tombstones from
 *      the local zone, so a cross-AZ partition heal cannot resurrect a deleted
 *      room. (Intra-AZ blips are short, cross-AZ partitions can outlast them.)
 *
 * Topology: 9-node 3+3+3 RaftClusterHarness. We use the harness purely to get
 * a real ZoneTopology + ClusterManager wiring per node — the actual room-
 * ownership demo runs on top of `CrdtEntityRegistry` (Class A), so we don't
 * need the Raft path. We just need the topology surface the harness provides.
 */

import { RaftClusterHarness } from '../../../test/harnesses/raft-cluster-harness';
import { ConsistentHashRing } from '../../../src/routing/ConsistentHashRing';
import { ZoneSpreadPlacement } from '../../../src/routing/ZoneSpreadPlacement';
import { CrdtEntityRegistry } from '../../../src/cluster/entity/CrdtEntityRegistry';
import type { ZoneTopology } from '../../../src/cluster/topology/ZoneTopology';
import type { EntityUpdate } from '../../../src/cluster/entity/types';

jest.setTimeout(30_000);

const ROOM_IDS: string[] = Array.from({ length: 30 }, (_, i) => `room-${i}`);
const REPLICATION_FACTOR = 3;

describe('room-ownership multi-AZ scenario (P6, Class A)', () => {
  let harness: RaftClusterHarness;
  /** All 9 node IDs, ordered by harness index. */
  let nodeIds: string[];
  /** ZoneTopology wired by the harness on node 0 — single source of truth. */
  let topology: ZoneTopology;

  beforeAll(async () => {
    harness = new RaftClusterHarness(9, {
      topology: {
        'az-a': [0, 1, 2],
        'az-b': [3, 4, 5],
        'az-c': [6, 7, 8],
      },
      // 9-node InMemory convergence is slower than 3-node — relax timing.
      electionTimeoutMinMs: 200,
      electionTimeoutMaxMs: 400,
      heartbeatIntervalMs: 50,
    });
    await harness.start();

    nodeIds = harness.nodes.map((n) => n.id);
    topology = harness.getNode(0).zoneTopology!;

    // Force a few gossip rounds so node 0's ZoneTopology has zone mappings
    // for every peer (otherwise getZoneFor returns null and ZoneSpreadPlacement
    // falls back to the local zone). We don't strictly need full membership
    // convergence to test the placement strategy, but the assertions get
    // tighter when every peer is classified.
    const start = Date.now();
    while (Date.now() - start < 8_000) {
      for (const n of harness.nodes) {
        await n.clusterManager.sendImmediateGossip().catch(() => {});
      }
      const allKnown = nodeIds
        .filter((id) => id !== harness.getNode(0).id)
        .every((id) => topology.getZoneFor(id) !== null);
      if (allKnown) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  afterAll(async () => {
    await harness.stop();
  });

  // ---------------------------------------------------------------------------
  // 1. ZoneSpreadPlacement: 30 rooms each get replicas in 3 distinct zones.
  // ---------------------------------------------------------------------------
  it('ZoneSpreadPlacement: 30 rooms each get replicas in 3 distinct zones', () => {
    const ring = new ConsistentHashRing(100);
    for (const id of nodeIds) ring.addNode(id);

    const placement = new ZoneSpreadPlacement(ring, topology);

    for (const roomId of ROOM_IDS) {
      const decision = placement.resolve(roomId, REPLICATION_FACTOR);
      expect(decision.nodes).toHaveLength(REPLICATION_FACTOR);
      // Three distinct zones — exactly what room-ownership relies on for
      // single-AZ-failure tolerance.
      expect(new Set(decision.zones).size).toBe(REPLICATION_FACTOR);
      expect(decision.degraded).toBe(false);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. AZ-failure: kill one zone, every room still has at least one replica.
  // ---------------------------------------------------------------------------
  it('AZ-failure: kill 1 zone, every room still has at least 1 surviving replica', async () => {
    // Compute placements BEFORE killing, using the full 9-node ring. After
    // we kill az-c, the SAME placement must still have ≥1 node alive — that
    // is the durability contract ZoneSpreadPlacement provides.
    const ring = new ConsistentHashRing(100);
    for (const id of nodeIds) ring.addNode(id);
    const placement = new ZoneSpreadPlacement(ring, topology);

    const placements = new Map<string, string[]>();
    for (const roomId of ROOM_IDS) {
      placements.set(roomId, placement.resolve(roomId, REPLICATION_FACTOR).nodes);
    }

    // Kill all of az-c (indices 6, 7, 8).
    const azCIndices = [6, 7, 8];
    const azCIds = new Set(azCIndices.map((i) => harness.getNode(i).id));
    await Promise.all(azCIndices.map((i) => harness.killNode(i)));

    // For each room, at least one of its 3 placed replicas must NOT be in az-c.
    for (const roomId of ROOM_IDS) {
      const replicas = placements.get(roomId)!;
      const survivors = replicas.filter((id) => !azCIds.has(id));
      expect(survivors.length).toBeGreaterThanOrEqual(1);
    }

    // Stronger property: with 3 zones and replicationFactor=3, each room
    // should have EXACTLY 2 replicas surviving (one per remaining zone).
    for (const roomId of ROOM_IDS) {
      const replicas = placements.get(roomId)!;
      const survivors = replicas.filter((id) => !azCIds.has(id));
      expect(survivors).toHaveLength(2);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. P4b CRDT zone-aware tombstone TTL: cross-zone outlives intra-zone.
  //
  // Distinguishes Class A room-ownership from kv-database/queue-worker:
  // partition-safety leans on tombstones surviving long enough that a stale
  // CREATE arriving from across an AZ boundary cannot resurrect a deleted
  // room. We exercise the function-form TTL with the live ZoneTopology.
  // ---------------------------------------------------------------------------
  it('P4b CRDT zone-aware tombstone TTL: cross-zone tombstones live longer than intra-zone', async () => {
    const intraZoneTTLMs = 1_000;
    const crossZoneTTLMs = 60_000;

    // Local node is `raft-node-0` (az-a). Author of an intra-zone tombstone
    // is another az-a peer; cross-zone author is from az-b.
    const intraZoneAuthor = harness.getNode(1).id; // az-a
    const crossZoneAuthor = harness.getNode(3).id; // az-b

    const registry = new CrdtEntityRegistry(harness.getNode(0).id, {
      tombstoneTTLMs: ({ remoteZone, localZone }) =>
        remoteZone === localZone ? intraZoneTTLMs : crossZoneTTLMs,
      zoneTopology: topology,
    });
    await registry.start();

    const intraRoomId = 'room-intra';
    const crossRoomId = 'room-cross';
    const t0 = Date.now();

    const update = (
      entityId: string,
      ownerNodeId: string,
      operation: 'CREATE' | 'DELETE',
      version: number,
    ): EntityUpdate => ({
      entityId,
      ownerNodeId,
      operation,
      version,
      timestamp: t0,
      metadata: {},
    });

    // Insert + delete both rooms.
    await registry.applyRemoteUpdate(update(intraRoomId, intraZoneAuthor, 'CREATE', 1));
    await registry.applyRemoteUpdate(update(intraRoomId, intraZoneAuthor, 'DELETE', 2));
    await registry.applyRemoteUpdate(update(crossRoomId, crossZoneAuthor, 'CREATE', 1));
    await registry.applyRemoteUpdate(update(crossRoomId, crossZoneAuthor, 'DELETE', 2));

    // Compact 2s into the future. Intra-zone TTL=1s → evicted; cross-zone
    // TTL=60s → retained.
    const after2s = registry.compact(t0 + 2_000);
    expect(after2s.tombstonesEvicted).toBe(1);

    // Compact 65s into the future. Cross-zone TTL=60s → now evicted.
    const after65s = registry.compact(t0 + 65_000);
    expect(after65s.tombstonesEvicted).toBe(1);

    await registry.stop();
  });
});
