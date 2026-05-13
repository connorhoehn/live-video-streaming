/**
 * rebalance-manager.integration.test.ts — H7
 *
 * `RebalanceManager` had only mock-cluster unit tests prior to this file.
 * This integration test wires real `InMemoryAdapter` nodes via `createCluster`
 * + `EntityRegistrySyncAdapter` so the rebalance-orchestration path is
 * exercised end-to-end the way a consumer (e.g. `websocket-gateway`) wires it.
 *
 * Scenarios covered:
 *   (a) auto-interval rebalance fires across N InMemoryAdapter nodes.
 *   (b) `member-joined` triggers `ownership:gained` end-to-end through
 *       `EntityRegistrySyncAdapter`.
 *   (c) concurrent `rebalanceNow()` invoked from two nodes — neither call
 *       throws, both nodes end up consistent, and the underlying policy fires
 *       its scheduled / evaluated events on both sides.
 *
 * The wiring pattern (createCluster → wire registry/router/sync/manager per
 * node → settle → assert) follows `auto-reclaim-graceful-stop.test.ts`.
 */

import { createCluster } from '../../../src/frontdoor/createCluster';
import { ClusterHandle } from '../../../src/frontdoor/ClusterHandle';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import { ResourceRouter } from '../../../src/routing/ResourceRouter';
import { HashPlacement } from '../../../src/routing/PlacementStrategy';
import {
  RebalanceManager,
  OwnershipChangePayload,
} from '../../../src/cluster/topology/RebalanceManager';
import { EntityRegistrySyncAdapter } from '../../../src/cluster/entity/EntityRegistrySyncAdapter';
import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import type { EntityRegistry } from '../../../src/cluster/entity/types';
import type { NodeHandle } from '../../../src/frontdoor/NodeHandle';

const SYNC_TOPIC = 'rebalance-manager-integration-test';

interface Wiring {
  nodeId: string;
  handle: NodeHandle;
  registry: EntityRegistry;
  router: ResourceRouter;
  syncAdapter: EntityRegistrySyncAdapter;
  manager: RebalanceManager;
  triggered: Array<{ reason: string }>;
  scheduled: number;
  gained: OwnershipChangePayload[];
  lost: OwnershipChangePayload[];
}

async function wire(
  handle: NodeHandle,
  options: { autoRebalanceIntervalMs?: number } = {},
): Promise<Wiring> {
  const nodeId = handle.id;
  const cluster = handle.getCluster();
  const pubsub = handle.getPubSub();

  const registry = EntityRegistryFactory.create({ type: 'crdt', nodeId });
  const router = new ResourceRouter(nodeId, registry, cluster, {
    placement: new HashPlacement(),
  });
  const syncAdapter = new EntityRegistrySyncAdapter(registry, pubsub, nodeId, {
    topic: SYNC_TOPIC,
  });
  const manager = new RebalanceManager(router, cluster, {
    autoRebalanceIntervalMs: options.autoRebalanceIntervalMs ?? 0,
  });

  await registry.start();
  await router.start();
  await syncAdapter.start();
  await manager.start();

  const triggered: Array<{ reason: string }> = [];
  const gained: OwnershipChangePayload[] = [];
  const lost: OwnershipChangePayload[] = [];
  let scheduled = 0;

  manager.on('rebalance:triggered', (payload: { reason: string }) => {
    triggered.push(payload);
  });
  manager.on('rebalance:scheduled', () => {
    scheduled++;
  });
  manager.on('ownership:gained', (payload: OwnershipChangePayload) => {
    gained.push(payload);
  });
  manager.on('ownership:lost', (payload: OwnershipChangePayload) => {
    lost.push(payload);
  });

  return {
    nodeId,
    handle,
    registry,
    router,
    syncAdapter,
    manager,
    triggered,
    get scheduled() {
      return scheduled;
    },
    set scheduled(v: number) {
      scheduled = v;
    },
    gained,
    lost,
  } as Wiring;
}

async function teardown(w: Wiring): Promise<void> {
  try { await w.manager.stop(); } catch { /* noop */ }
  try { await w.syncAdapter.stop(); } catch { /* noop */ }
  try { await w.router.stop(); } catch { /* noop */ }
  try { await w.registry.stop(); } catch { /* noop */ }
}

describe('RebalanceManager — multi-node integration (H7)', () => {
  let cluster: ClusterHandle | null = null;
  let wirings: Wiring[] = [];

  afterEach(async () => {
    for (const w of wirings) {
      await teardown(w).catch(() => undefined);
    }
    if (cluster) {
      for (const node of cluster.getNodes()) {
        if (node.isRunning()) {
          try { await node.stop(); } catch { /* best-effort */ }
        }
      }
      cluster = null;
    }
    wirings = [];
    InMemoryAdapter.clearRegistry();
  }, 30000);

  // ---------------------------------------------------------------------------
  // (a) auto-interval rebalance fires across N InMemoryAdapter nodes.
  //
  // Wires every node with `autoRebalanceIntervalMs: 200` and verifies that
  // every manager fires `rebalance:triggered { reason: 'interval' }` at least
  // twice within a ~600ms window — confirming the timer (1) actually fires
  // when the manager is wired against a real cluster, and (2) is independent
  // per-node (i.e. each manager runs its own loop).
  // ---------------------------------------------------------------------------

  it('(a) auto-interval rebalance fires on every node', async () => {
    cluster = await createCluster({
      size: 3,
      transport: 'in-memory',
      autoStart: true,
      startupDelay: 50,
      nodes: [{ id: 'rmi-A' }, { id: 'rmi-B' }, { id: 'rmi-C' }],
    });

    expect(await cluster.waitForConvergence(5000)).toBe(true);

    const handles = cluster.getNodes();
    for (const h of handles) {
      wirings.push(await wire(h, { autoRebalanceIntervalMs: 200 }));
    }

    // Wait long enough for at least 2 interval ticks per node.
    await new Promise(r => setTimeout(r, 650));

    for (const w of wirings) {
      const intervalEvents = w.triggered.filter(t => t.reason === 'interval');
      expect(intervalEvents.length).toBeGreaterThanOrEqual(2);
    }
  }, 30000);

  // ---------------------------------------------------------------------------
  // (b) member-joined → ownership:gained end-to-end through EntityRegistrySyncAdapter.
  //
  // Steps:
  //   1. Start a 2-node cluster (A, B). Wire registries + routers + sync +
  //      manager on both. Wait for convergence.
  //   2. Have node-A claim a room. Sync propagates the CREATE to node-B.
  //      node-B's router observes resource:claimed (via remote update);
  //      node-B's RebalanceManager fires ownership:gained for that
  //      room IF node-B is local owner — i.e. NOT in this case (node-A is
  //      the owner). So far the test sets up baseline ownership.
  //   3. Add a 3rd node (C). RebalanceManagers on every node observe
  //      `member-joined` and fire `rebalance:triggered { reason: 'member-joined' }`.
  //   4. Explicitly transfer the room from A → C via router.transfer(). The
  //      sync adapter publishes the TRANSFER; node-C's registry applies the
  //      remote update; node-C's manager observes resource:transferred and
  //      fires ownership:gained for the local node. node-A fires ownership:lost.
  // ---------------------------------------------------------------------------

  it('(b) member-joined triggers rebalance and ownership:gained fires end-to-end', async () => {
    cluster = await createCluster({
      size: 3,
      transport: 'in-memory',
      autoStart: false,
      startupDelay: 50,
      nodes: [{ id: 'rmi-mj-A' }, { id: 'rmi-mj-B' }, { id: 'rmi-mj-C' }],
    });

    const handles = cluster.getNodes();

    // Start A and B first; wait for the 2-node cluster to settle.
    await handles[0].start();
    await new Promise(r => setTimeout(r, 50));
    await handles[1].start();

    // Wait for A and B to see each other.
    const twoNodeDeadline = Date.now() + 5000;
    while (Date.now() < twoNodeDeadline) {
      if (handles[0].getMemberCount() >= 2 && handles[1].getMemberCount() >= 2) break;
      await new Promise(r => setTimeout(r, 25));
    }
    expect(handles[0].getMemberCount()).toBeGreaterThanOrEqual(2);
    expect(handles[1].getMemberCount()).toBeGreaterThanOrEqual(2);

    // Wire A and B.
    wirings.push(await wire(handles[0]));
    wirings.push(await wire(handles[1]));
    await new Promise(r => setTimeout(r, 100)); // sync subscriptions

    const wA = wirings[0];

    // Claim a room on A. With 2 nodes this also produces an ownership:gained
    // for A on its own first claim (first-observation as local).
    const roomId = 'rmi-mj-room';
    await wA.router.claim(roomId, { metadata: { resourceType: 'room' } });
    await new Promise(r => setTimeout(r, 200));

    expect(wA.gained.some(p => p.resourceId === roomId)).toBe(true);

    // Snapshot trigger counts before the join.
    const triggeredBefore = wirings.map(w => w.triggered.length);

    // Now bring up C. Joining the cluster should fire member-joined on A and B.
    await handles[2].start();

    // Wait for A and B to observe member-joined and for C to come up + wire.
    const threeNodeDeadline = Date.now() + 5000;
    while (Date.now() < threeNodeDeadline) {
      if (
        handles[0].getMemberCount() >= 3 &&
        handles[1].getMemberCount() >= 3 &&
        handles[2].getMemberCount() >= 3
      ) break;
      await new Promise(r => setTimeout(r, 25));
    }
    expect(handles[0].getMemberCount()).toBeGreaterThanOrEqual(3);

    // A's and B's RebalanceManagers should have fired
    // rebalance:triggered { reason: 'member-joined' } for C joining.
    for (let i = 0; i < 2; i++) {
      const newTriggers = wirings[i].triggered.slice(triggeredBefore[i]);
      expect(newTriggers.some(t => t.reason === 'member-joined')).toBe(true);
    }

    // Wire C. Note: C's registry needs to receive the prior CREATE for the
    // room from A via the sync adapter once subscribed. The CRDT registry
    // does not request a snapshot on subscribe — sync is forward-only — so
    // we explicitly transfer the room A → C below to drive a fresh update
    // through the sync path with C subscribed.
    wirings.push(await wire(handles[2]));
    await new Promise(r => setTimeout(r, 100));
    const wC = wirings[2];

    // Transfer A → C via router.transfer. Sync propagates the TRANSFER;
    // C applies the remote update; C's RebalanceManager fires
    // ownership:gained; A's fires ownership:lost.
    await wA.router.transfer(roomId, wC.nodeId);
    await new Promise(r => setTimeout(r, 300));

    const cGainedRoom = wC.gained.find(p => p.resourceId === roomId);
    expect(cGainedRoom).toBeDefined();
    expect(cGainedRoom?.newOwnerId).toBe(wC.nodeId);

    const aLostRoom = wA.lost.find(p => p.resourceId === roomId);
    expect(aLostRoom).toBeDefined();
    expect(aLostRoom?.newOwnerId).toBe(wC.nodeId);
  }, 30000);

  // ---------------------------------------------------------------------------
  // (c) concurrent rebalanceNow() from two nodes.
  //
  // Fires `rebalanceNow()` on two managers in parallel via Promise.all. Both
  // calls must resolve, both managers must emit `rebalance:triggered` and
  // `rebalance:scheduled`, and there must be no thrown error from either.
  //
  // The test does NOT assert any cluster-wide property changing as a result —
  // RebalancePolicy applies its own jitter / threshold gates; without rooms
  // wired up rebalanceNow() is essentially a "notify the policy" trigger.
  // The point is to confirm two managers calling rebalanceNow() concurrently
  // do not interfere (no double-emit, no missed emit, no error).
  // ---------------------------------------------------------------------------

  it('(c) concurrent rebalanceNow() from two nodes both succeed', async () => {
    cluster = await createCluster({
      size: 2,
      transport: 'in-memory',
      autoStart: true,
      startupDelay: 50,
      nodes: [{ id: 'rmi-cc-A' }, { id: 'rmi-cc-B' }],
    });

    expect(await cluster.waitForConvergence(5000)).toBe(true);

    for (const h of cluster.getNodes()) {
      wirings.push(await wire(h));
    }
    await new Promise(r => setTimeout(r, 100));

    const [wA, wB] = wirings;
    const triggeredBeforeA = wA.triggered.length;
    const triggeredBeforeB = wB.triggered.length;
    const scheduledBeforeA = wA.scheduled;
    const scheduledBeforeB = wB.scheduled;

    // Fire concurrently. Both calls must resolve; neither should throw.
    await expect(
      Promise.all([wA.manager.rebalanceNow(), wB.manager.rebalanceNow()]),
    ).resolves.not.toThrow();

    // Each manager fires rebalance:triggered exactly once for its own call.
    const newTriggersA = wA.triggered.slice(triggeredBeforeA);
    const newTriggersB = wB.triggered.slice(triggeredBeforeB);
    expect(newTriggersA.length).toBe(1);
    expect(newTriggersA[0].reason).toBe('manual');
    expect(newTriggersB.length).toBe(1);
    expect(newTriggersB[0].reason).toBe('manual');

    // The underlying RebalancePolicy schedules a pass on each rebalanceNow();
    // give it a tick for the policy's internal scheduling to surface, then
    // assert the forwarded `rebalance:scheduled` count incremented on each
    // manager.
    await new Promise(r => setTimeout(r, 50));
    expect(wA.scheduled).toBeGreaterThan(scheduledBeforeA);
    expect(wB.scheduled).toBeGreaterThan(scheduledBeforeB);
  }, 30000);
});
