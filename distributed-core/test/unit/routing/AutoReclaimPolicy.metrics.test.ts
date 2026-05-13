/**
 * Metrics tests for AutoReclaimPolicy. Closes audit M4 (v0.3.3).
 *
 * The unit test reuses the existing AutoReclaimPolicy.test.ts harness shape:
 * a stubbed cluster + an in-memory registry + an EventEmitter-driven router.
 * Drives each metric-emitting code path and asserts the registered counters
 * advanced. Also asserts the no-registry path stays a no-op.
 */

import { EventEmitter } from 'events';
import { ResourceRouter } from '../../../src/routing/ResourceRouter';
import { AutoReclaimPolicy } from '../../../src/routing/AutoReclaimPolicy';
import { LocalPlacement } from '../../../src/routing/PlacementStrategy';
import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import { PlacementStrategy } from '../../../src/routing/types';
import { MembershipEntry } from '../../../src/cluster/types';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';

function makeCluster(localNodeId: string, peers: { id: string; address: string; port: number }[] = []) {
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
    getLocalNodeInfo: () => ({ id: localNodeId, status: 'ALIVE', lastSeen: Date.now(), version: 1 }),
    on: (event: string, h: (...args: any[]) => void) => emitter.on(event, h),
    off: (event: string, h: (...args: any[]) => void) => emitter.off(event, h),
    emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    simulateLeave: (nodeId: string) => {
      const entry = membership.get(nodeId);
      if (entry) membership.set(nodeId, { ...entry, status: 'DEAD' });
      emitter.emit('member-left', nodeId);
    },
  };
}

const activeRouters: ResourceRouter[] = [];
const activePolicies: AutoReclaimPolicy[] = [];

async function setup(opts: { withMetrics: boolean; strategy?: PlacementStrategy }) {
  const localNodeId = 'node-1';
  const peers = [{ id: 'node-2', address: '10.0.0.2', port: 7001 }];
  const cluster = makeCluster(localNodeId, peers);
  const registry = EntityRegistryFactory.createMemory(localNodeId, { enableTestMode: true });
  const router = new ResourceRouter(localNodeId, registry, cluster as any);
  await router.start();
  activeRouters.push(router);

  const metrics = new MetricsRegistry(localNodeId);
  const policy = new AutoReclaimPolicy(router, {
    strategy: opts.strategy ?? new LocalPlacement(),
    jitterMs: 0,
    maxClaimAttempts: 1,
    metrics: opts.withMetrics ? metrics : undefined,
  });
  activePolicies.push(policy);
  await policy.start();

  return { router, cluster, registry, policy, metrics };
}

describe('AutoReclaimPolicy metrics', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    for (const p of activePolicies.splice(0)) {
      await p.stop();
    }
    for (const r of activeRouters.splice(0)) {
      await r.stop();
    }
  });

  it('increments reclaim.attempt.count + reclaim.success.count on a successful reclaim', async () => {
    const { cluster, registry, policy, metrics } = await setup({ withMetrics: true });

    await registry.applyRemoteUpdate({
      entityId: 'room-success', ownerNodeId: 'node-2', version: 1,
      timestamp: Date.now(), operation: 'CREATE', metadata: {},
    });

    const succeeded = new Promise((resolve) => policy.once('reclaim:succeeded', resolve));
    cluster.simulateLeave('node-2');
    jest.advanceTimersByTime(10);
    await succeeded;

    expect(metrics.counter('reclaim.attempt.count').get()).toBe(1);
    expect(metrics.counter('reclaim.success.count').get()).toBe(1);
  });

  it('increments reclaim.skip.count{reason=strategy-chose-other} when another node is selected', async () => {
    const otherNodeStrategy: PlacementStrategy = {
      selectNode: () => 'node-2',
    };
    const { cluster, registry, metrics } = await setup({
      withMetrics: true,
      strategy: otherNodeStrategy,
    });

    await registry.applyRemoteUpdate({
      entityId: 'room-skip', ownerNodeId: 'node-2', version: 1,
      timestamp: Date.now(), operation: 'CREATE', metadata: {},
    });
    cluster.simulateLeave('node-2');

    expect(
      metrics.counter('reclaim.skip.count', { reason: 'strategy-chose-other' }).get(),
    ).toBe(1);
    expect(metrics.counter('reclaim.attempt.count').get()).toBe(0);
  });

  it('increments reclaim.failure.count when claim throws and attempts are exhausted', async () => {
    const { router, cluster, registry, policy, metrics } = await setup({ withMetrics: true });

    jest.spyOn(router, 'claim').mockRejectedValue(new Error('conflict: already claimed'));

    await registry.applyRemoteUpdate({
      entityId: 'room-fail', ownerNodeId: 'node-2', version: 1,
      timestamp: Date.now(), operation: 'CREATE', metadata: {},
    });

    const failed = new Promise((resolve) => policy.once('reclaim:failed', resolve));
    cluster.simulateLeave('node-2');
    jest.advanceTimersByTime(10);
    await failed;

    expect(metrics.counter('reclaim.failure.count').get()).toBe(1);
    expect(metrics.counter('reclaim.success.count').get()).toBe(0);
  });

  it('does not register any reclaim.* metrics when no registry is passed', async () => {
    const { cluster, registry, policy, metrics } = await setup({ withMetrics: false });

    await registry.applyRemoteUpdate({
      entityId: 'room-noop', ownerNodeId: 'node-2', version: 1,
      timestamp: Date.now(), operation: 'CREATE', metadata: {},
    });
    const succeeded = new Promise((resolve) => policy.once('reclaim:succeeded', resolve));
    cluster.simulateLeave('node-2');
    jest.advanceTimersByTime(10);
    await succeeded;

    const names = metrics.getMetricNames();
    expect(names.filter((n) => n.startsWith('reclaim.'))).toHaveLength(0);
  });
});
