/**
 * registry-operations.integration.test.ts
 *
 * Integration tests for RaftEntityRegistry operating over a 3-node Raft cluster.
 * Uses the RaftClusterHarness which wires up in-process Raft nodes connected
 * via InMemoryAdapter. Each test validates that entity operations proposed
 * through Raft consensus replicate correctly across the cluster.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import type { EntityRecord } from '../../../../src/cluster/entity/types';

jest.setTimeout(30000);

describe('RaftEntityRegistry — integration', () => {
  let harness: RaftClusterHarness;

  beforeAll(async () => {
    harness = new RaftClusterHarness(3);
    await harness.start();
  });

  afterAll(async () => {
    await harness.stop();
  });

  // Helper: wait for an entity to become null (deleted/expired) on a node.
  async function waitForEntityGone(
    nodeIndex: number,
    entityId: string,
    timeoutMs = 5000,
  ): Promise<void> {
    const node = harness.getNode(nodeIndex);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const entity = node.registry.getEntity(entityId);
      if (!entity) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Entity ${entityId} still present on node ${nodeIndex} after ${timeoutMs}ms`);
  }

  // Helper: wait for an entity's ownerNodeId to match on a follower.
  async function waitForOwner(
    nodeIndex: number,
    entityId: string,
    expectedOwner: string,
    timeoutMs = 5000,
  ): Promise<void> {
    const node = harness.getNode(nodeIndex);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const entity = node.registry.getEntity(entityId);
      if (entity && entity.ownerNodeId === expectedOwner) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(
      `Entity ${entityId} owner did not become ${expectedOwner} on node ${nodeIndex} within ${timeoutMs}ms`,
    );
  }

  // ---------------------------------------------------------------------------
  // 1. proposeEntity creates entity on leader
  // ---------------------------------------------------------------------------

  it('proposeEntity creates entity on leader', async () => {
    const leader = await harness.waitForLeader(10000);

    const record = await leader.registry.proposeEntity('entity-1', { key: 'value' });

    expect(record).toBeDefined();
    expect(record.entityId).toBe('entity-1');
    expect(record.ownerNodeId).toBe(leader.id);
    expect(record.metadata).toEqual({ key: 'value' });
    expect(record.version).toBeGreaterThan(0);
    expect(record.createdAt).toBeGreaterThan(0);
    expect(record.lastUpdated).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // 2. Created entity replicates to followers
  // ---------------------------------------------------------------------------

  it('created entity replicates to followers', async () => {
    const leader = await harness.waitForLeader(10000);

    await leader.registry.proposeEntity('entity-replicated', { replicated: true });

    // Find a follower index
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);

    const followerIndex = harness.nodes.indexOf(followers[0]);
    await harness.waitForEntity(followerIndex, 'entity-replicated');

    const followerRecord = followers[0].registry.getEntity('entity-replicated');
    expect(followerRecord).not.toBeNull();
    expect(followerRecord!.entityId).toBe('entity-replicated');
    expect(followerRecord!.ownerNodeId).toBe(leader.id);
    expect(followerRecord!.metadata).toEqual({ replicated: true });
  });

  // ---------------------------------------------------------------------------
  // 3. updateEntity modifies metadata
  // ---------------------------------------------------------------------------

  it('updateEntity modifies metadata', async () => {
    const leader = await harness.waitForLeader(10000);

    await leader.registry.proposeEntity('entity-update', { version: 1 });
    const updated = await leader.registry.updateEntity('entity-update', { version: 2, extra: 'data' });

    expect(updated.metadata).toEqual(expect.objectContaining({ version: 2, extra: 'data' }));

    // Verify on a follower
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);
    const followerIndex = harness.nodes.indexOf(followers[0]);

    // Wait for the updated version to replicate
    const start = Date.now();
    while (Date.now() - start < 5000) {
      const record = followers[0].registry.getEntity('entity-update');
      if (record && record.metadata?.version === 2) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const followerRecord = followers[0].registry.getEntity('entity-update');
    expect(followerRecord).not.toBeNull();
    expect(followerRecord!.metadata).toEqual(expect.objectContaining({ version: 2, extra: 'data' }));
  });

  // ---------------------------------------------------------------------------
  // 4. releaseEntity deletes entity
  // ---------------------------------------------------------------------------

  it('releaseEntity deletes entity', async () => {
    const leader = await harness.waitForLeader(10000);

    await leader.registry.proposeEntity('entity-delete', { temp: true });

    // Verify it exists first
    expect(leader.registry.getEntity('entity-delete')).not.toBeNull();

    await leader.registry.releaseEntity('entity-delete');

    // Verify on leader
    expect(leader.registry.getEntity('entity-delete')).toBeNull();

    // Verify deletion replicated to all followers
    const followers = harness.getFollowers();
    for (const follower of followers) {
      const idx = harness.nodes.indexOf(follower);
      await waitForEntityGone(idx, 'entity-delete');
      expect(follower.registry.getEntity('entity-delete')).toBeNull();
    }
  });

  // ---------------------------------------------------------------------------
  // 5. transferEntity changes ownership
  // ---------------------------------------------------------------------------

  it('transferEntity changes ownership', async () => {
    const leader = await harness.waitForLeader(10000);
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);

    const targetNodeId = followers[0].id;

    await leader.registry.proposeEntity('entity-transfer', { owner: 'original' });
    const transferred = await leader.registry.transferEntity('entity-transfer', targetNodeId);

    expect(transferred.ownerNodeId).toBe(targetNodeId);

    // Verify on all nodes
    for (let i = 0; i < harness.nodes.length; i++) {
      await waitForOwner(i, 'entity-transfer', targetNodeId);
      const record = harness.getNode(i).registry.getEntity('entity-transfer');
      expect(record).not.toBeNull();
      expect(record!.ownerNodeId).toBe(targetNodeId);
    }
  });

  // ---------------------------------------------------------------------------
  // 6. getAllKnownEntities returns all
  // ---------------------------------------------------------------------------

  it('getAllKnownEntities returns all', async () => {
    const leader = await harness.waitForLeader(10000);

    await leader.registry.proposeEntity('batch-a', { idx: 1 });
    await leader.registry.proposeEntity('batch-b', { idx: 2 });
    await leader.registry.proposeEntity('batch-c', { idx: 3 });

    // Wait for replication on every node
    for (let i = 0; i < harness.nodes.length; i++) {
      await harness.waitForEntity(i, 'batch-a');
      await harness.waitForEntity(i, 'batch-b');
      await harness.waitForEntity(i, 'batch-c');
    }

    for (const node of harness.nodes) {
      const all = node.registry.getAllKnownEntities();
      const batchIds = all
        .map((e) => e.entityId)
        .filter((id) => id.startsWith('batch-'));
      expect(batchIds).toContain('batch-a');
      expect(batchIds).toContain('batch-b');
      expect(batchIds).toContain('batch-c');
    }
  });

  // ---------------------------------------------------------------------------
  // 7. getEntitiesByNode filters correctly
  // ---------------------------------------------------------------------------

  it('getEntitiesByNode filters correctly', async () => {
    const leader = await harness.waitForLeader(10000);
    const followers = harness.getFollowers();
    expect(followers.length).toBeGreaterThanOrEqual(1);

    const targetNodeId = followers[0].id;

    // Create entity on leader (owned by leader)
    await leader.registry.proposeEntity('by-node-leader', { owner: 'leader' });

    // Create entity then transfer to follower (owned by follower)
    await leader.registry.proposeEntity('by-node-follower', { owner: 'follower' });
    await leader.registry.transferEntity('by-node-follower', targetNodeId);

    // Wait for replication
    for (let i = 0; i < harness.nodes.length; i++) {
      await waitForOwner(i, 'by-node-follower', targetNodeId);
      await harness.waitForEntity(i, 'by-node-leader');
    }

    // Check getEntitiesByNode for the leader
    const leaderEntities = leader.registry.getEntitiesByNode(leader.id);
    const leaderEntityIds = leaderEntities.map((e) => e.entityId);
    expect(leaderEntityIds).toContain('by-node-leader');
    expect(leaderEntityIds).not.toContain('by-node-follower');

    // Check getEntitiesByNode for the follower
    const followerEntities = leader.registry.getEntitiesByNode(targetNodeId);
    const followerEntityIds = followerEntities.map((e) => e.entityId);
    expect(followerEntityIds).toContain('by-node-follower');
    expect(followerEntityIds).not.toContain('by-node-leader');
  });

  // ---------------------------------------------------------------------------
  // 8. proposeEntity with TTL
  // ---------------------------------------------------------------------------

  it('proposeEntity with TTL expires after timeout', async () => {
    const leader = await harness.waitForLeader(10000);

    const record = await leader.registry.proposeEntity('ttl-entity', {}, { ttlMs: 500 });

    expect(record.expiresAt).toBeDefined();
    expect(record.expiresAt).toBeGreaterThan(Date.now() - 100); // should be ~now + 500

    // Entity should be visible immediately
    expect(leader.registry.getEntity('ttl-entity')).not.toBeNull();

    // Wait for TTL to expire
    await new Promise((r) => setTimeout(r, 600));

    // Entity should now be gone (expired)
    expect(leader.registry.getEntity('ttl-entity')).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 9. Events emitted on leader
  // ---------------------------------------------------------------------------

  it('entity:created event emitted on leader', async () => {
    const leader = await harness.waitForLeader(10000);

    const receivedEvents: EntityRecord[] = [];
    const handler = (record: EntityRecord) => {
      receivedEvents.push(record);
    };

    leader.registry.on('entity:created', handler);

    try {
      await leader.registry.proposeEntity('event-entity', { evented: true });

      // Wait briefly for event delivery
      await new Promise((r) => setTimeout(r, 100));

      expect(receivedEvents.length).toBeGreaterThanOrEqual(1);

      const eventRecord = receivedEvents.find((r) => r.entityId === 'event-entity');
      expect(eventRecord).toBeDefined();
      expect(eventRecord!.entityId).toBe('event-entity');
      expect(eventRecord!.ownerNodeId).toBe(leader.id);
      expect(eventRecord!.metadata).toEqual({ evented: true });
    } finally {
      leader.registry.off('entity:created', handler);
    }
  });
});
