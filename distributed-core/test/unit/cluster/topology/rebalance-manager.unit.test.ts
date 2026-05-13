/**
 * Unit tests for RebalanceManager (DC-4.1 path (a) first cut).
 *
 * Coverage targets per the acceptance criteria:
 *   1. Lifecycle (start / stop / isStarted, idempotency).
 *   2. Manual rebalance via rebalanceNow().
 *   3. Automatic rebalance triggered on cluster member-joined.
 *   4. Ownership events (ownership:gained / ownership:lost) fire when
 *      ResourceRegistry emits resource:migrated and the local node crosses
 *      the ownership boundary.
 *
 * Test pattern follows the existing conventions in:
 *   - test/unit/routing/AutoReclaimPolicy.test.ts
 *   - test/unit/routing/RebalancePolicy.test.ts
 *   - test/unit/cluster/topology/ClusterTopologyManager.test.ts
 *
 * Specifically: a stub ClusterManager that exposes EventEmitter + a
 * Map-shaped membership, and EntityRegistryFactory.createMemory() for the
 * router's persistence layer.
 */

import { EventEmitter } from 'events';
import { ResourceRouter } from '../../../../src/routing/ResourceRouter';
import {
  RebalanceManager,
  OwnershipChangePayload,
} from '../../../../src/cluster/topology/RebalanceManager';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { MembershipEntry, NodeInfo } from '../../../../src/cluster/types';
import {
  ResourceMetadata,
  ResourceState,
  ResourceHealth,
  DistributionStrategy,
} from '../../../../src/cluster/resources/types';

// ---------------------------------------------------------------------------
// Minimal cluster stub. Mirrors RebalancePolicy.test.ts.
// ---------------------------------------------------------------------------

function makeCluster(
  localNodeId: string,
  peers: { id: string; address: string; port: number }[] = []
) {
  const emitter = new EventEmitter();
  const membership = new Map<string, MembershipEntry>();

  membership.set(localNodeId, {
    id: localNodeId,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
    metadata: { address: '127.0.0.1', port: 7000 },
  } as MembershipEntry);

  for (const peer of peers) {
    membership.set(peer.id, {
      id: peer.id,
      status: 'ALIVE',
      lastSeen: Date.now(),
      version: 1,
      lastUpdated: Date.now(),
      metadata: { address: peer.address, port: peer.port },
    } as MembershipEntry);
  }

  return {
    getMembership: () => membership,
    getLocalNodeInfo: () => ({
      id: localNodeId,
      status: 'ALIVE',
      lastSeen: Date.now(),
      version: 1,
    }),
    on: (event: string, handler: (...args: any[]) => void) =>
      emitter.on(event, handler),
    off: (event: string, handler: (...args: any[]) => void) =>
      emitter.off(event, handler),
    emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    listenerCount: (event: string) => emitter.listenerCount(event),
    _membership: membership,
    _emitter: emitter,
    simulateJoin: (peer: { id: string; address: string; port: number }) => {
      membership.set(peer.id, {
        id: peer.id,
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        lastUpdated: Date.now(),
        metadata: { address: peer.address, port: peer.port },
      } as MembershipEntry);
      const info: NodeInfo = {
        id: peer.id,
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        metadata: { address: peer.address, port: peer.port },
      };
      emitter.emit('member-joined', info);
    },
    simulateLeave: (nodeId: string) => {
      const entry = membership.get(nodeId);
      if (entry) membership.set(nodeId, { ...entry, status: 'DEAD' });
      emitter.emit('member-left', nodeId);
    },
  };
}

// ---------------------------------------------------------------------------
// Resource-metadata helper (only the fields the manager actually inspects).
// ---------------------------------------------------------------------------

function makeResourceMetadata(
  resourceId: string,
  ownerNodeId: string,
  resourceType = 'room'
): ResourceMetadata {
  return {
    resourceId,
    resourceType,
    nodeId: ownerNodeId,
    state: ResourceState.ACTIVE,
    health: ResourceHealth.HEALTHY,
    timestamp: Date.now(),
    capacity: { current: 0, max: 100 },
    distribution: {
      strategy: DistributionStrategy.LEAST_LOADED,
      replicationFactor: 1,
      shardCount: 1,
    },
    performance: { latency: 0, throughput: 0, errorRate: 0 },
    metadata: {},
  } as unknown as ResourceMetadata;
}

// ---------------------------------------------------------------------------
// Setup helpers + cleanup harness.
// ---------------------------------------------------------------------------

const activeRouters: ResourceRouter[] = [];
const activeManagers: RebalanceManager[] = [];
const activeRegistryEmitters: EventEmitter[] = [];

interface Setup {
  router: ResourceRouter;
  cluster: ReturnType<typeof makeCluster>;
  registry: ReturnType<typeof EntityRegistryFactory.createMemory>;
  manager: RebalanceManager;
  resourceRegistry: EventEmitter;
}

async function makeSetup(
  options: {
    localNodeId?: string;
    peers?: { id: string; address: string; port: number }[];
    autoRebalanceIntervalMs?: number;
    withResourceRegistry?: boolean;
  } = {}
): Promise<Setup> {
  const localNodeId = options.localNodeId ?? 'node-1';
  const peers = options.peers ?? [];
  const cluster = makeCluster(localNodeId, peers);
  const registry = EntityRegistryFactory.createMemory(localNodeId, {
    enableTestMode: true,
  });
  const router = new ResourceRouter(localNodeId, registry, cluster as any);
  await router.start();
  activeRouters.push(router);

  // The manager only ever needs the .on/.off surface from ResourceRegistry —
  // we expose a plain EventEmitter so the test can fire synthetic
  // resource:migrated events without spinning up a real EntityRegistry.
  const resourceRegistry = options.withResourceRegistry
    ? new EventEmitter()
    : null;
  if (resourceRegistry) activeRegistryEmitters.push(resourceRegistry);

  const manager = new RebalanceManager(router, cluster as any, {
    autoRebalanceIntervalMs: options.autoRebalanceIntervalMs ?? 0,
    resourceRegistry: (resourceRegistry as unknown) as any,
  });
  activeManagers.push(manager);

  return {
    router,
    cluster,
    registry,
    manager,
    resourceRegistry: resourceRegistry ?? new EventEmitter(),
  };
}

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();

  for (const m of activeManagers.splice(0)) {
    if (m.isStarted()) await m.stop();
  }
  for (const r of activeRouters.splice(0)) {
    await r.stop();
  }
  activeRegistryEmitters.length = 0;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RebalanceManager', () => {
  // -------------------------------------------------------------------------
  // 1. Lifecycle
  // -------------------------------------------------------------------------

  describe('lifecycle', () => {
    it('reports started === false before start() and true after', async () => {
      const { manager } = await makeSetup();
      expect(manager.isStarted()).toBe(false);
      await manager.start();
      expect(manager.isStarted()).toBe(true);
      await manager.stop();
      expect(manager.isStarted()).toBe(false);
    });

    it('start() and stop() are idempotent', async () => {
      const { manager } = await makeSetup();
      await manager.start();
      await manager.start(); // second call is a no-op
      expect(manager.isStarted()).toBe(true);
      await manager.stop();
      await manager.stop(); // second call is a no-op
      expect(manager.isStarted()).toBe(false);
    });

    it('removes all cluster listeners on stop()', async () => {
      const { manager, cluster } = await makeSetup();
      const baseline = cluster.listenerCount('member-joined');
      await manager.start();
      // The manager itself adds 1 listener; the underlying RebalancePolicy
      // (default trigger 'member-joined') also adds 1. Either way, the
      // post-start count is strictly greater, and post-stop must return to
      // baseline (no leaked listeners).
      expect(cluster.listenerCount('member-joined')).toBeGreaterThan(baseline);
      await manager.stop();
      expect(cluster.listenerCount('member-joined')).toBe(baseline);
    });

    it('starts and stops underlying policies it owns', async () => {
      const { manager } = await makeSetup();
      const rebalance = manager.getRebalancePolicy();
      const reclaim = manager.getAutoReclaimPolicy();

      expect(rebalance.isStarted()).toBe(false);
      expect(reclaim.isStarted()).toBe(false);

      await manager.start();
      expect(rebalance.isStarted()).toBe(true);
      expect(reclaim.isStarted()).toBe(true);

      await manager.stop();
      expect(rebalance.isStarted()).toBe(false);
      expect(reclaim.isStarted()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Manual rebalance via rebalanceNow()
  // -------------------------------------------------------------------------

  describe('rebalanceNow()', () => {
    it('emits rebalance:triggered with reason="manual" by default', async () => {
      const { manager } = await makeSetup();
      await manager.start();

      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);

      await manager.rebalanceNow();

      expect(triggered).toHaveBeenCalledTimes(1);
      expect(triggered.mock.calls[0][0]).toEqual({ reason: 'manual' });
    });

    it('forwards rebalance:scheduled from the underlying policy', async () => {
      const { manager } = await makeSetup();
      await manager.start();

      const scheduled = jest.fn();
      manager.on('rebalance:scheduled', scheduled);

      await manager.rebalanceNow();

      expect(scheduled).toHaveBeenCalledTimes(1);
    });

    it('is a no-op when the manager is not started', async () => {
      const { manager } = await makeSetup();
      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);
      await manager.rebalanceNow();
      expect(triggered).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 3. Automatic rebalance on membership change
  // -------------------------------------------------------------------------

  describe('membership-driven triggers', () => {
    it('triggers a rebalance pass when a new member joins', async () => {
      const { manager, cluster } = await makeSetup();
      await manager.start();

      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);

      cluster.simulateJoin({ id: 'node-2', address: '10.0.0.2', port: 7001 });

      // simulateJoin emits synchronously; the manager schedules synchronously.
      expect(triggered).toHaveBeenCalledTimes(1);
      expect(triggered.mock.calls[0][0]).toEqual({ reason: 'member-joined' });
    });

    it('triggers a rebalance pass when a member leaves', async () => {
      const { manager, cluster } = await makeSetup({
        peers: [{ id: 'node-2', address: '10.0.0.2', port: 7001 }],
      });
      await manager.start();

      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);

      cluster.simulateLeave('node-2');

      expect(triggered).toHaveBeenCalledTimes(1);
      expect(triggered.mock.calls[0][0]).toEqual({ reason: 'member-left' });
    });

    it('does NOT trigger after stop()', async () => {
      const { manager, cluster } = await makeSetup();
      await manager.start();
      await manager.stop();

      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);

      cluster.simulateJoin({ id: 'node-2', address: '10.0.0.2', port: 7001 });

      expect(triggered).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Ownership events on resource:migrated
  // -------------------------------------------------------------------------

  describe('ownership events', () => {
    it('emits ownership:gained when local node becomes new owner', async () => {
      const { manager, resourceRegistry } = await makeSetup({
        withResourceRegistry: true,
      });
      await manager.start();

      const gained = jest.fn();
      const lost = jest.fn();
      manager.on('ownership:gained', gained);
      manager.on('ownership:lost', lost);

      // Prime cache: first observation says room-a is owned by node-2.
      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-a', 'node-2')
      );
      expect(gained).not.toHaveBeenCalled();
      expect(lost).not.toHaveBeenCalled();

      // Now node-1 (local) becomes the owner.
      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-a', 'node-1')
      );

      expect(gained).toHaveBeenCalledTimes(1);
      const payload = gained.mock.calls[0][0] as OwnershipChangePayload;
      expect(payload.resourceId).toBe('room-a');
      expect(payload.newOwnerId).toBe('node-1');
      expect(payload.previousOwnerId).toBe('node-2');
      expect(lost).not.toHaveBeenCalled();
    });

    it('emits ownership:lost when local node was owner and is no longer', async () => {
      const { manager, resourceRegistry } = await makeSetup({
        withResourceRegistry: true,
      });
      await manager.start();

      const gained = jest.fn();
      const lost = jest.fn();
      manager.on('ownership:gained', gained);
      manager.on('ownership:lost', lost);

      // Prime cache: first observation is "local owns room-b". By design this
      // ALSO fires ownership:gained — first-observe-as-local is treated as a
      // gain (covers the "we became owner via migration before we'd seen the
      // resource" case). Reset before the actual test action.
      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-b', 'node-1')
      );
      expect(gained).toHaveBeenCalledTimes(1);
      expect(lost).not.toHaveBeenCalled();
      gained.mockClear();

      // Migrate to node-2.
      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-b', 'node-2')
      );

      expect(lost).toHaveBeenCalledTimes(1);
      const payload = lost.mock.calls[0][0] as OwnershipChangePayload;
      expect(payload.resourceId).toBe('room-b');
      expect(payload.newOwnerId).toBe('node-2');
      expect(payload.previousOwnerId).toBe('node-1');
      expect(gained).not.toHaveBeenCalled();
    });

    it('does not emit on remote-to-remote transitions', async () => {
      const { manager, resourceRegistry } = await makeSetup({
        withResourceRegistry: true,
      });
      await manager.start();

      const gained = jest.fn();
      const lost = jest.fn();
      manager.on('ownership:gained', gained);
      manager.on('ownership:lost', lost);

      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-c', 'node-2')
      );
      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-c', 'node-3')
      );

      expect(gained).not.toHaveBeenCalled();
      expect(lost).not.toHaveBeenCalled();
    });

    it('stops emitting ownership events after stop()', async () => {
      const { manager, resourceRegistry } = await makeSetup({
        withResourceRegistry: true,
      });
      await manager.start();
      await manager.stop();

      const gained = jest.fn();
      manager.on('ownership:gained', gained);

      resourceRegistry.emit(
        'resource:migrated',
        makeResourceMetadata('room-d', 'node-1')
      );

      expect(gained).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // resource:created — covers AutoReclaim's claim-based reclaim path that
    // emits CREATE-not-TRANSFER. websocket-gateway needs ownership:gained to
    // fire here so they can hydrate presence on a reclaimed room.
    // -----------------------------------------------------------------------

    it('emits ownership:gained on resource:created when local is the new owner', async () => {
      const { manager, resourceRegistry } = await makeSetup({
        withResourceRegistry: true,
      });
      await manager.start();

      const gained = jest.fn();
      manager.on('ownership:gained', gained);

      resourceRegistry.emit(
        'resource:created',
        makeResourceMetadata('orphan-room', 'node-1') // local
      );

      expect(gained).toHaveBeenCalledTimes(1);
      const payload = gained.mock.calls[0][0] as OwnershipChangePayload;
      expect(payload.resourceId).toBe('orphan-room');
      expect(payload.newOwnerId).toBe('node-1');
      expect(payload.previousOwnerId).toBeNull();
    });

    it('does NOT emit ownership:gained on resource:created when remote is the new owner', async () => {
      const { manager, resourceRegistry } = await makeSetup({
        withResourceRegistry: true,
      });
      await manager.start();

      const gained = jest.fn();
      manager.on('ownership:gained', gained);

      resourceRegistry.emit(
        'resource:created',
        makeResourceMetadata('peer-room', 'node-2') // remote
      );

      expect(gained).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 5. Auto-rebalance interval (timer-driven)
  // -------------------------------------------------------------------------

  describe('auto-rebalance interval', () => {
    it('fires rebalance:triggered on the configured interval', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

      const { manager } = await makeSetup({
        autoRebalanceIntervalMs: 5000,
      });
      await manager.start();

      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);

      jest.advanceTimersByTime(5_500);
      expect(triggered).toHaveBeenCalledTimes(1);
      expect(triggered.mock.calls[0][0]).toEqual({ reason: 'interval' });

      jest.advanceTimersByTime(5_000);
      expect(triggered).toHaveBeenCalledTimes(2);
    });

    it('does not start a timer when autoRebalanceIntervalMs === 0', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

      const { manager } = await makeSetup({ autoRebalanceIntervalMs: 0 });
      await manager.start();

      const triggered = jest.fn();
      manager.on('rebalance:triggered', triggered);

      jest.advanceTimersByTime(60_000);
      expect(triggered).not.toHaveBeenCalled();
    });
  });
});
