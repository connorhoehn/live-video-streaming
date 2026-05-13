/**
 * ResourceRouter.member-status.unit.test.ts
 *
 * Focused unit coverage for the path-C fix shipped in v0.3.2 — the
 * member-status tracking that fires `_handleNodeLeft` on ALIVE → non-ALIVE
 * transitions, before the failure detector marks a peer DEAD.
 *
 * The integration test (test/integration/auto-reclaim-graceful-stop.test.ts)
 * verifies the end-to-end behaviour through a real cluster. This unit test
 * exercises the router's transition-detection logic in isolation against a
 * mock ClusterManager so regressions surface fast.
 */

import { EventEmitter } from 'events';
import { ResourceRouter } from '../../../src/routing/ResourceRouter';
import { LocalPlacement } from '../../../src/routing/PlacementStrategy';
import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import type { MembershipEntry } from '../../../src/cluster/types';
import type { ResourceHandle } from '../../../src/routing/types';

function makeCluster(localNodeId: string, peerIds: string[] = []) {
  const emitter = new EventEmitter();
  const membership = new Map<string, MembershipEntry>();

  const seed = (id: string, status: MembershipEntry['status'] = 'ALIVE') => {
    membership.set(id, {
      id,
      status,
      lastSeen: Date.now(),
      version: 1,
      lastUpdated: Date.now(),
      metadata: { address: '127.0.0.1', port: 7000 },
    } as MembershipEntry);
  };

  seed(localNodeId);
  for (const peer of peerIds) seed(peer);

  return {
    getMembership: () => membership,
    on: (event: string, handler: (...args: any[]) => void) => emitter.on(event, handler),
    off: (event: string, handler: (...args: any[]) => void) => emitter.off(event, handler),
    emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    seedJoin: (id: string, status: MembershipEntry['status'] = 'ALIVE') => {
      seed(id, status);
      emitter.emit('member:joined', { id, status });
    },
    update: (id: string, status: MembershipEntry['status']) => {
      const existing = membership.get(id);
      if (existing) membership.set(id, { ...existing, status });
      emitter.emit('member:updated', { id, status });
    },
  };
}

describe('ResourceRouter member-status tracking (path-C v0.3.2)', () => {
  let cluster: ReturnType<typeof makeCluster>;
  let registry: ReturnType<typeof EntityRegistryFactory.create>;
  let router: ResourceRouter;

  beforeEach(async () => {
    cluster = makeCluster('node-A', ['node-B', 'node-C']);
    registry = EntityRegistryFactory.create({ type: 'memory', nodeId: 'node-A' });
    router = new ResourceRouter('node-A', registry, cluster as any, {
      placement: new LocalPlacement(),
    });
    await router.start();
  });

  afterEach(async () => {
    await router.stop();
  });

  it('fires resource:orphaned for entities owned by a peer that transitions ALIVE → LEAVING', async () => {
    // Seed a peer-owned entity into the registry as if it had been synced from node-B.
    await registry.applyRemoteUpdate({
      entityId: 'room-1',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    // Initial member:joined seeds prev='ALIVE'.
    cluster.seedJoin('node-B', 'ALIVE');

    // Transition to LEAVING — should fire orphan emission.
    cluster.update('node-B', 'LEAVING');

    expect(orphaned).toEqual(['room-1']);
  });

  it('fires resource:orphaned on ALIVE → DEAD via member:updated', async () => {
    await registry.applyRemoteUpdate({
      entityId: 'room-2',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    cluster.seedJoin('node-B', 'ALIVE');
    cluster.update('node-B', 'DEAD');

    expect(orphaned).toEqual(['room-2']);
  });

  it('does NOT fire on ALIVE → ALIVE (no transition)', async () => {
    await registry.applyRemoteUpdate({
      entityId: 'room-3',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    cluster.seedJoin('node-B', 'ALIVE');
    cluster.update('node-B', 'ALIVE');

    expect(orphaned).toEqual([]);
  });

  it('emits orphans only once across the LEAVING → DEAD sequence (idempotent)', async () => {
    await registry.applyRemoteUpdate({
      entityId: 'room-4',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    cluster.seedJoin('node-B', 'ALIVE');
    cluster.update('node-B', 'LEAVING');
    cluster.update('node-B', 'DEAD');
    // Also fire member-left, which is what markDead would do via ClusterManager:
    cluster.emit('member-left', 'node-B');

    // First orphan emission flagged the per-node guard. The DEAD update and
    // member-left fire pass through but find no entities owned by node-B
    // (the orphan emission already cleared them — well, the registry hasn't
    // actually deleted them, but the integration with AutoReclaim does). For
    // this unit test, what we verify is just that the *router's* transition
    // logic doesn't re-fire orphans for the same departure.
    expect(orphaned.length).toBe(1);
  });

  it('ignores transitions on the local node', async () => {
    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    // Local node "transitions" — should be ignored even though we send the event.
    cluster.update('node-A', 'LEAVING');

    expect(orphaned).toEqual([]);
  });

  it('clears the guard on SUSPECT → ALIVE recovery so a future departure fires again', async () => {
    await registry.applyRemoteUpdate({
      entityId: 'room-5',
      ownerNodeId: 'node-B',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    cluster.seedJoin('node-B', 'ALIVE');
    cluster.update('node-B', 'SUSPECT'); // first departure fires
    expect(orphaned.length).toBe(1);

    // Recover the entity into the registry so the second departure has
    // something to orphan. (After the first orphan event, AutoReclaim would
    // have either reclaimed or the registry would still hold node-B's entry;
    // for this unit test we re-seed to keep state simple.)
    await registry.applyRemoteUpdate({
      entityId: 'room-6',
      ownerNodeId: 'node-B',
      version: 2,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    cluster.update('node-B', 'ALIVE'); // recovery — clears guard
    cluster.update('node-B', 'LEAVING'); // genuine new departure

    // Second orphan emission for room-5 (still in registry) and room-6.
    expect(orphaned.length).toBeGreaterThan(1);
  });

  it('seeds _peerStatus from member:joined so the very first ALIVE → LEAVING transition fires', async () => {
    // Specifically guards against the bug fixed during the v0.3.2 work where
    // _peerStatus was only populated by member:updated. The first observed
    // status change of a freshly-discovered peer must still fire orphans.
    await registry.applyRemoteUpdate({
      entityId: 'room-7',
      ownerNodeId: 'node-D',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: {},
    });

    const orphaned: string[] = [];
    router.on('resource:orphaned', (h: ResourceHandle) => orphaned.push(h.resourceId));

    cluster.seedJoin('node-D', 'ALIVE');
    cluster.update('node-D', 'LEAVING');

    expect(orphaned).toEqual(['room-7']);
  });
});
