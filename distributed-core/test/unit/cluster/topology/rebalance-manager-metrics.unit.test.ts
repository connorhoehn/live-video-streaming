/**
 * Metrics tests for RebalanceManager. Closes audit M4 (v0.3.3).
 *
 * Mirrors the failure-detector-metrics.unit.test.ts pattern: build the
 * manager with an optional MetricsRegistry, drive the metric-emitting
 * surfaces, then assert the registered counters/histograms reflect the
 * activity. Also asserts the no-registry path stays a no-op.
 */

import { EventEmitter } from 'events';
import { ResourceRouter } from '../../../../src/routing/ResourceRouter';
import { RebalanceManager } from '../../../../src/cluster/topology/RebalanceManager';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { MembershipEntry } from '../../../../src/cluster/types';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

// ---------------------------------------------------------------------------
// Cluster stub copied verbatim from the existing rebalance-manager unit test.
// ---------------------------------------------------------------------------

function makeCluster(localNodeId: string) {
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

  return {
    getMembership: () => membership,
    getLocalNodeInfo: () => ({
      id: localNodeId,
      status: 'ALIVE',
      lastSeen: Date.now(),
      version: 1,
    }),
    on: (event: string, handler: (...args: any[]) => void) => emitter.on(event, handler),
    off: (event: string, handler: (...args: any[]) => void) => emitter.off(event, handler),
    emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    listenerCount: (event: string) => emitter.listenerCount(event),
  };
}

const activeRouters: ResourceRouter[] = [];
const activeManagers: RebalanceManager[] = [];

afterEach(async () => {
  for (const m of activeManagers.splice(0)) {
    if (m.isStarted()) await m.stop();
  }
  for (const r of activeRouters.splice(0)) {
    await r.stop();
  }
});

async function makeManager(opts: { withMetrics: boolean }) {
  const localNodeId = 'node-1';
  const cluster = makeCluster(localNodeId);
  const registry = EntityRegistryFactory.createMemory(localNodeId, {
    enableTestMode: true,
  });
  const router = new ResourceRouter(localNodeId, registry, cluster as any);
  await router.start();
  activeRouters.push(router);

  const metrics = new MetricsRegistry(localNodeId);
  const manager = new RebalanceManager(router, cluster as any, {
    autoRebalanceIntervalMs: 0,
    metrics: opts.withMetrics ? metrics : undefined,
  });
  activeManagers.push(manager);
  return { manager, metrics };
}

describe('RebalanceManager metrics', () => {
  it('increments rebalance.triggered.count{reason} on rebalanceNow()', async () => {
    const { manager, metrics } = await makeManager({ withMetrics: true });
    await manager.start();

    await manager.rebalanceNow('manual');
    await manager.rebalanceNow('manual');
    await manager.rebalanceNow('member-joined');

    expect(metrics.counter('rebalance.triggered.count', { reason: 'manual' }).get()).toBe(2);
    expect(metrics.counter('rebalance.triggered.count', { reason: 'member-joined' }).get()).toBe(1);
  });

  it('observes rebalance.duration_ms{reason} on every dispatched trigger', async () => {
    const { manager, metrics } = await makeManager({ withMetrics: true });
    await manager.start();

    await manager.rebalanceNow('interval');
    await manager.rebalanceNow('interval');

    const snap = metrics.histogram('rebalance.duration_ms', { reason: 'interval' }).getSnapshot();
    expect(snap.count).toBe(2);
  });

  it('does not register any rebalance.* metrics when no registry is passed', async () => {
    const { manager, metrics } = await makeManager({ withMetrics: false });
    await manager.start();

    await manager.rebalanceNow('manual');

    const names = metrics.getMetricNames();
    expect(names.filter((n) => n.startsWith('rebalance.'))).toHaveLength(0);
  });
});
