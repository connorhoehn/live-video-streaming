import { CrdtEntityRegistry } from '../../../../src/cluster/entity/CrdtEntityRegistry';
import { EntityUpdate, EntityRecord } from '../../../../src/cluster/entity/types';

/**
 * Regression test for the CRDT remote-event bug discovered during the
 * websocket-gateway v0.3.0 partition recommendation.
 *
 * `CrdtEntityRegistry.applyRemoteUpdate` previously mutated state silently,
 * breaking every downstream listener (ResourceRegistry → RebalanceManager
 * ownership events). This test pins the fix: remote updates emit the same
 * entity:* events as local mutations and as InMemoryEntityRegistry's
 * applyRemoteUpdate.
 */
describe('CrdtEntityRegistry — remote update event emission', () => {
  let registry: CrdtEntityRegistry;

  beforeEach(async () => {
    registry = new CrdtEntityRegistry('node-A');
    await registry.start();
  });

  afterEach(async () => {
    await registry.stop();
  });

  function makeUpdate(
    entityId: string,
    operation: EntityUpdate['operation'],
    ownerNodeId: string,
    version: number,
    metadata?: Record<string, any>,
  ): EntityUpdate {
    return {
      entityId,
      operation,
      ownerNodeId,
      version,
      timestamp: Date.now(),
      metadata,
    };
  }

  it('CREATE for a new entity emits entity:created', async () => {
    const events: EntityRecord[] = [];
    registry.on('entity:created', (r: EntityRecord) => events.push(r));

    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 1));

    expect(events).toHaveLength(1);
    expect(events[0].entityId).toBe('room-1');
    expect(events[0].ownerNodeId).toBe('node-B');
  });

  it('UPDATE on an existing entity (same owner) emits entity:updated', async () => {
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 1));

    const events: EntityRecord[] = [];
    registry.on('entity:updated', (r: EntityRecord) => events.push(r));

    await registry.applyRemoteUpdate(
      makeUpdate('room-1', 'UPDATE', 'node-B', 5, { capacity: 100 }),
    );

    expect(events).toHaveLength(1);
    expect((events[0].metadata as { capacity?: number }).capacity).toBe(100);
  });

  it('TRANSFER on an existing entity emits entity:transferred', async () => {
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 1));

    const events: EntityRecord[] = [];
    registry.on('entity:transferred', (r: EntityRecord) => events.push(r));

    await registry.applyRemoteUpdate(makeUpdate('room-1', 'TRANSFER', 'node-C', 5));

    expect(events).toHaveLength(1);
    expect(events[0].ownerNodeId).toBe('node-C');
  });

  it('DELETE on an existing entity emits entity:deleted', async () => {
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 1));

    const events: EntityRecord[] = [];
    registry.on('entity:deleted', (r: EntityRecord) => events.push(r));

    await registry.applyRemoteUpdate(makeUpdate('room-1', 'DELETE', 'node-B', 5));

    expect(events).toHaveLength(1);
    expect(events[0].entityId).toBe('room-1');
  });

  it('does NOT emit when the incoming update loses the LWW contest', async () => {
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 10));

    const events: EntityRecord[] = [];
    registry.on('entity:updated', (r: EntityRecord) => events.push(r));
    registry.on('entity:transferred', (r: EntityRecord) => events.push(r));

    // Older logical timestamp — should be dropped silently.
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'UPDATE', 'node-B', 5));

    expect(events).toHaveLength(0);
  });

  it('does NOT emit when a tombstone beats the incoming CREATE', async () => {
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 1));
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'DELETE', 'node-B', 5));

    const events: EntityRecord[] = [];
    registry.on('entity:created', (r: EntityRecord) => events.push(r));

    // Tombstone at version 5 — older CREATE should not resurrect.
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-C', 3));

    expect(events).toHaveLength(0);
  });

  it('partition-heal scenario: UPDATE that changes the owner emits entity:transferred (the load-bearing case for RebalanceManager.ownership:lost)', async () => {
    // Both halves CREATE the same room during a partition. node-B wins by
    // logical timestamp; node-C's losing CREATE arrives after heal.
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'CREATE', 'node-B', 10));

    const transfers: EntityRecord[] = [];
    registry.on('entity:transferred', (r: EntityRecord) => transfers.push(r));

    // Simulate: heal applies node-C's claim, but node-C's logical timestamp is
    // newer. Owner changes B → C.
    await registry.applyRemoteUpdate(makeUpdate('room-1', 'UPDATE', 'node-C', 20));

    expect(transfers).toHaveLength(1);
    expect(transfers[0].ownerNodeId).toBe('node-C');
  });
});
