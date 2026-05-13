/**
 * Unit tests for ClusterScope and ScopedLock.
 *
 * Verifies that cluster.scope(domain) returns cached, namespaced views
 * that prefix all IDs passed to the underlying lock, router, and election
 * primitives.
 */

import { Cluster, ClusterConfig } from '../../../src/cluster/Cluster';
import { ClusterScope } from '../../../src/cluster/ClusterScope';
import { ScopedLock } from '../../../src/cluster/ScopedLock';
import { ClusterLeaderElection } from '../../../src/cluster/locks/ClusterLeaderElection';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import {
  RebalanceManager,
  OwnershipChangePayload,
} from '../../../src/cluster/topology/RebalanceManager';

function baseConfig(overrides: Partial<ClusterConfig> = {}): ClusterConfig {
  return {
    nodeId: `node-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'test.scope',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    ...overrides,
  };
}

describe('Cluster.scope() — instance caching', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns the same ClusterScope instance for the same domain', async () => {
    cluster = await Cluster.create(baseConfig());
    const a = cluster.scope('rooms');
    const b = cluster.scope('rooms');
    expect(a).toBe(b);
    expect(a).toBeInstanceOf(ClusterScope);
  });

  it('returns different ClusterScope instances for different domains', async () => {
    cluster = await Cluster.create(baseConfig());
    const a = cluster.scope('rooms');
    const b = cluster.scope('workers');
    expect(a).not.toBe(b);
  });
});

describe('ClusterScope — scoped lock', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('scope.lock is a ScopedLock instance', async () => {
    cluster = await Cluster.create(baseConfig());
    const scope = cluster.scope('rooms');
    expect(scope.lock).toBeInstanceOf(ScopedLock);
  });

  it('scoped lock.tryAcquire() prefixes the lockId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    const handle = await scope.lock.tryAcquire('mutex-1');
    expect(handle).not.toBeNull();
    // The underlying lock stores the prefixed lockId
    expect(handle!.lockId).toBe('rooms:mutex-1');
  });

  it('scoped lock.acquire() prefixes the lockId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    const handle = await scope.lock.acquire('mutex-2');
    expect(handle.lockId).toBe('rooms:mutex-2');
  });

  it('scoped lock.release() delegates correctly to the underlying lock', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    const handle = await scope.lock.acquire('mutex-3');
    // Release should not throw
    await scope.lock.release(handle);
    // Lock is no longer held
    expect(cluster.lock.isHeldLocally('rooms:mutex-3')).toBe(false);
  });

  it('scoped lock.getCurrentFencingToken() prefixes the lockId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    // Before any acquire, fencing token is 0n
    expect(scope.lock.getCurrentFencingToken('mutex-4')).toBe(0n);
    // Acquire to bump the token
    const handle = await scope.lock.acquire('mutex-4');
    expect(scope.lock.getCurrentFencingToken('mutex-4')).toBeGreaterThan(0n);
    // Verify it's reading the prefixed lockId on the underlying lock
    expect(cluster.lock.getCurrentFencingToken('rooms:mutex-4')).toBe(
      scope.lock.getCurrentFencingToken('mutex-4'),
    );
    await scope.lock.release(handle);
  });
});

describe('ClusterScope — scoped resource routing', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('scoped claim() prefixes the resourceId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('channels');
    const handle = await scope.claim('chan-1');
    expect(handle.resourceId).toBe('channels:chan-1');
    expect(handle.ownerNodeId).toBe(cluster.router.nodeId);
  });

  it('scoped release() prefixes the resourceId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('channels');
    await scope.claim('chan-2');
    // Resource is owned locally
    expect(cluster.router.isLocal('channels:chan-2')).toBe(true);
    await scope.release('chan-2');
    // Resource is no longer owned
    expect(cluster.router.isLocal('channels:chan-2')).toBe(false);
  });

  it('scoped route() prefixes the resourceId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('channels');
    await scope.claim('chan-3');
    const target = await scope.route('chan-3');
    expect(target).not.toBeNull();
    expect(target!.nodeId).toBe(cluster.router.nodeId);
    expect(target!.isLocal).toBe(true);
  });

  it('scoped route() returns null for unclaimed resources', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('channels');
    const target = await scope.route('nonexistent');
    expect(target).toBeNull();
  });
});

describe('ClusterScope — scoped elections', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('scoped election() prefixes the groupId and caches the instance', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    const e1 = scope.election('leader');
    const e2 = scope.election('leader');
    expect(e1).toBe(e2);
    expect(e1).toBeInstanceOf(ClusterLeaderElection);
    // The underlying cluster should have the prefixed groupId
    const underlying = cluster.election('rooms:leader');
    expect(underlying).toBe(e1);
  });

  it('scoped election() returns different instances for different groups', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    const e1 = scope.election('leader-a');
    const e2 = scope.election('leader-b');
    expect(e1).not.toBe(e2);
  });

  it('different scopes produce different elections for the same groupId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rooms = cluster.scope('rooms');
    const workers = cluster.scope('workers');
    const e1 = rooms.election('leader');
    const e2 = workers.election('leader');
    expect(e1).not.toBe(e2);
    // They map to different underlying elections
    expect(cluster.election('rooms:leader')).toBe(e1);
    expect(cluster.election('workers:leader')).toBe(e2);
  });
});

// ---------------------------------------------------------------------------
// DC-FR-3: expanded ClusterScope surface — getEntity / isLocal / on / off.
// ---------------------------------------------------------------------------

/**
 * Build an OwnershipChangePayload with sensible defaults so each test only
 * needs to override the fields it cares about.
 */
function makeOwnershipPayload(
  overrides: Partial<OwnershipChangePayload> = {},
): OwnershipChangePayload {
  return {
    resourceId: 'rooms:room-x',
    resourceType: 'room',
    newOwnerId: 'node-a',
    previousOwnerId: null,
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('ClusterScope — getEntity / isLocal proxies (DC-FR-3)', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('getEntity() returns the record (with stripped entityId) for an in-scope id', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    await scope.claim('room-1');

    const record = scope.getEntity('room-1');
    expect(record).not.toBeNull();
    // Prefix is stripped before returning to the consumer
    expect(record!.entityId).toBe('room-1');
    expect(record!.ownerNodeId).toBe(cluster.router.nodeId);
    // Underlying registry still holds the prefixed id
    expect(cluster.registry.getEntity('rooms:room-1')).not.toBeNull();
  });

  it('getEntity() returns null for an out-of-scope (unprefixed) id', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rooms = cluster.scope('rooms');
    const workers = cluster.scope('workers');
    await rooms.claim('room-1');

    // workers scope doesn't see the rooms:room-1 entity
    expect(workers.getEntity('room-1')).toBeNull();
    // Plain id outside any scope: also null
    expect(rooms.getEntity('does-not-exist')).toBeNull();
  });

  it('isLocal() proxies to router.isLocal with the prefixed id', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('rooms');
    await scope.claim('room-2');
    expect(scope.isLocal('room-2')).toBe(true);
    // Underlying router agrees on the prefixed id
    expect(cluster.router.isLocal('rooms:room-2')).toBe(true);
    // Out-of-scope id is not local on this scope
    expect(scope.isLocal('not-claimed')).toBe(false);
  });
});

describe('ClusterScope — registry event proxy (DC-FR-3)', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('on("entity:created") fires only for in-scope ids, with prefix stripped', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rooms = cluster.scope('rooms');
    const workers = cluster.scope('workers');

    const roomsSeen: string[] = [];
    const workersSeen: string[] = [];
    rooms.on('entity:created', (record) => roomsSeen.push(record.entityId));
    workers.on('entity:created', (record) => workersSeen.push(record.entityId));

    await rooms.claim('room-evt-1');
    await workers.claim('worker-evt-1');

    expect(roomsSeen).toEqual(['room-evt-1']);
    expect(workersSeen).toEqual(['worker-evt-1']);
  });

  it('on("entity:transferred") and "entity:deleted" strip the prefix', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rooms = cluster.scope('rooms');
    const transferred: string[] = [];
    const deleted: string[] = [];
    rooms.on('entity:transferred', (r) => transferred.push(r.entityId));
    rooms.on('entity:deleted', (r) => deleted.push(r.entityId));

    await rooms.claim('room-evt-2');
    // release → entity:deleted on the in-memory registry
    await rooms.release('room-evt-2');

    expect(deleted).toEqual(['room-evt-2']);
    // No transfer was performed — list is empty
    expect(transferred).toEqual([]);
  });

  it('off("entity:created") truly unsubscribes — handler is not invoked again', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rooms = cluster.scope('rooms');
    const seen: string[] = [];
    const handler = (record: { entityId: string }): void => {
      seen.push(record.entityId);
    };
    rooms.on('entity:created', handler);
    await rooms.claim('room-pre-off');
    expect(seen).toEqual(['room-pre-off']);

    rooms.off('entity:created', handler);
    await rooms.claim('room-post-off');
    // No new event after off()
    expect(seen).toEqual(['room-pre-off']);
  });

  it('off() on an unknown handler is a safe no-op', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rooms = cluster.scope('rooms');
    const neverRegistered = (): void => undefined;
    expect(() => rooms.off('entity:created', neverRegistered)).not.toThrow();
  });

  it('different scopes do not cross-pollute — scope("a") events do not leak to scope("b")', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const a = cluster.scope('a');
    const b = cluster.scope('b');
    const aSeen: string[] = [];
    const bSeen: string[] = [];
    a.on('entity:created', (r) => aSeen.push(r.entityId));
    b.on('entity:created', (r) => bSeen.push(r.entityId));

    await a.claim('thing-1');
    await b.claim('thing-2');

    expect(aSeen).toEqual(['thing-1']);
    expect(bSeen).toEqual(['thing-2']);
    // Sanity: no cross-leakage
    expect(aSeen).not.toContain('thing-2');
    expect(bSeen).not.toContain('thing-1');
  });
});

describe('ClusterScope — ownership event proxy (DC-FR-3)', () => {
  let cluster: Cluster;
  let rebalanceManager: RebalanceManager;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  function attachManager(c: Cluster): RebalanceManager {
    // Construct a RebalanceManager but DO NOT start it — we drive
    // the event surface directly via .emit() so the test stays
    // hermetic (no timers, no real rebalance plumbing).
    const rm = new RebalanceManager(c.router, c.clusterManager, {
      autoRebalanceIntervalMs: 0,
    });
    c.attachRebalanceManager(rm);
    return rm;
  }

  it('subscribing to "ownership:gained" without an attached manager throws', async () => {
    cluster = await Cluster.create(baseConfig());
    const scope = cluster.scope('rooms');
    expect(() => scope.on('ownership:gained', () => undefined)).toThrow(
      /attachRebalanceManager/,
    );
  });

  it('on("ownership:gained") fires only for scoped resources, with prefix stripped', async () => {
    cluster = await Cluster.create(baseConfig());
    rebalanceManager = attachManager(cluster);

    const rooms = cluster.scope('rooms');
    const seen: OwnershipChangePayload[] = [];
    rooms.on('ownership:gained', (payload) => seen.push(payload));

    // In-scope: should fire, with the prefix stripped
    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'rooms:room-A' }),
    );
    // Out-of-scope: should NOT fire
    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'workers:wkr-1' }),
    );
    // No prefix at all: should NOT fire
    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'naked-id' }),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0].resourceId).toBe('room-A');
    // Other payload fields are forwarded untouched
    expect(seen[0].newOwnerId).toBe('node-a');
  });

  it('on("ownership:lost") strips the prefix the same way', async () => {
    cluster = await Cluster.create(baseConfig());
    rebalanceManager = attachManager(cluster);

    const rooms = cluster.scope('rooms');
    const seen: OwnershipChangePayload[] = [];
    rooms.on('ownership:lost', (payload) => seen.push(payload));

    rebalanceManager.emit(
      'ownership:lost',
      makeOwnershipPayload({ resourceId: 'rooms:room-B', previousOwnerId: 'node-self' }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].resourceId).toBe('room-B');
    expect(seen[0].previousOwnerId).toBe('node-self');
  });

  it('off("ownership:gained") detaches the wrapper from the underlying manager', async () => {
    cluster = await Cluster.create(baseConfig());
    rebalanceManager = attachManager(cluster);

    const rooms = cluster.scope('rooms');
    const seen: string[] = [];
    const handler = (p: OwnershipChangePayload): void => {
      seen.push(p.resourceId);
    };
    rooms.on('ownership:gained', handler);

    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'rooms:r1' }),
    );
    rooms.off('ownership:gained', handler);
    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'rooms:r2' }),
    );

    expect(seen).toEqual(['r1']);
    // And the underlying manager has no leaked wrappers for our handler
    expect(rebalanceManager.listenerCount('ownership:gained')).toBe(0);
  });

  it('different scopes do not see each other’s ownership events', async () => {
    cluster = await Cluster.create(baseConfig());
    rebalanceManager = attachManager(cluster);

    const rooms = cluster.scope('rooms');
    const workers = cluster.scope('workers');
    const roomSeen: string[] = [];
    const workerSeen: string[] = [];
    rooms.on('ownership:gained', (p) => roomSeen.push(p.resourceId));
    workers.on('ownership:gained', (p) => workerSeen.push(p.resourceId));

    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'rooms:r1' }),
    );
    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'workers:w1' }),
    );

    expect(roomSeen).toEqual(['r1']);
    expect(workerSeen).toEqual(['w1']);
  });

  it('on() with the same handler twice is a no-op (single registration)', async () => {
    cluster = await Cluster.create(baseConfig());
    rebalanceManager = attachManager(cluster);

    const rooms = cluster.scope('rooms');
    const seen: string[] = [];
    const handler = (p: OwnershipChangePayload): void => {
      seen.push(p.resourceId);
    };
    rooms.on('ownership:gained', handler);
    rooms.on('ownership:gained', handler);

    rebalanceManager.emit(
      'ownership:gained',
      makeOwnershipPayload({ resourceId: 'rooms:once' }),
    );
    expect(seen).toEqual(['once']);
    // Underlying manager has exactly one wrapper attached, not two
    expect(rebalanceManager.listenerCount('ownership:gained')).toBe(1);
  });
});

describe('Cluster.attachRebalanceManager (DC-FR-3 plumbing)', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('rebalanceManager getter returns null until attached', async () => {
    cluster = await Cluster.create(baseConfig());
    expect(cluster.rebalanceManager).toBeNull();
  });

  it('attachRebalanceManager wires the instance and getter returns it', async () => {
    cluster = await Cluster.create(baseConfig());
    const rm = new RebalanceManager(cluster.router, cluster.clusterManager, {
      autoRebalanceIntervalMs: 0,
    });
    cluster.attachRebalanceManager(rm);
    expect(cluster.rebalanceManager).toBe(rm);
  });

  it('attaching the same instance twice is idempotent', async () => {
    cluster = await Cluster.create(baseConfig());
    const rm = new RebalanceManager(cluster.router, cluster.clusterManager, {
      autoRebalanceIntervalMs: 0,
    });
    cluster.attachRebalanceManager(rm);
    expect(() => cluster.attachRebalanceManager(rm)).not.toThrow();
    expect(cluster.rebalanceManager).toBe(rm);
  });

  it('attaching a different instance throws', async () => {
    cluster = await Cluster.create(baseConfig());
    const rm1 = new RebalanceManager(cluster.router, cluster.clusterManager, {
      autoRebalanceIntervalMs: 0,
    });
    const rm2 = new RebalanceManager(cluster.router, cluster.clusterManager, {
      autoRebalanceIntervalMs: 0,
    });
    cluster.attachRebalanceManager(rm1);
    expect(() => cluster.attachRebalanceManager(rm2)).toThrow(/already attached/);
  });
});
