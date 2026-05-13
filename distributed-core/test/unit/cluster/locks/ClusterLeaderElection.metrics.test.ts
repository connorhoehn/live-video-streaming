/**
 * Metrics tests for ClusterLeaderElection. Closes audit M4 (v0.3.3).
 */

import { EventEmitter } from 'events';
import { EntityRegistryFactory } from '../../../../src/cluster/entity/EntityRegistryFactory';
import { EntityRegistry } from '../../../../src/cluster/entity/types';
import { DistributedLock } from '../../../../src/cluster/locks/DistributedLock';
import { ClusterLeaderElection } from '../../../../src/cluster/locks/ClusterLeaderElection';
import { ResourceRouter } from '../../../../src/routing/ResourceRouter';
import { MembershipEntry } from '../../../../src/cluster/types';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

const LEASE_MS = 15_000;
const RENEW_MS = 5_000;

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
    getLocalNodeInfo: () => ({ id: localNodeId, status: 'ALIVE', lastSeen: Date.now(), version: 1 }),
    on: (event: string, h: (...args: any[]) => void) => emitter.on(event, h),
    off: (event: string, h: (...args: any[]) => void) => emitter.off(event, h),
    emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
  };
}

function makeElection(
  registry: EntityRegistry,
  nodeId: string,
  groupId: string,
  metrics?: MetricsRegistry,
) {
  const lock = new DistributedLock({
    registry,
    localNodeId: nodeId,
    defaultTtlMs: LEASE_MS,
    acquireTimeoutMs: 500,
    retryIntervalMs: 50,
  });
  const cluster = makeCluster(nodeId);
  const routerRegistry = EntityRegistryFactory.createMemory(nodeId, { enableTestMode: true });
  const router = new ResourceRouter(nodeId, routerRegistry, cluster as any);
  const election = new ClusterLeaderElection(groupId, nodeId, lock, router, {
    leaseDurationMs: LEASE_MS,
    renewIntervalMs: RENEW_MS,
    metrics,
  });
  return { election, router, lock };
}

describe('ClusterLeaderElection metrics', () => {
  let registry: EntityRegistry;
  const cleanup: ClusterLeaderElection[] = [];

  beforeEach(async () => {
    jest.useFakeTimers();
    registry = EntityRegistryFactory.createMemory('node-1', { enableTestMode: true });
    await registry.start();
  });

  afterEach(async () => {
    for (const election of cleanup.splice(0)) {
      try {
        await election.stop();
      } catch {
        // ignore
      }
    }
    jest.useRealTimers();
    await registry.stop();
  });

  it('increments leader_election.elected.count{group} when elected', async () => {
    const metrics = new MetricsRegistry('node-1');
    const { election } = makeElection(registry, 'node-1', 'group-a', metrics);
    cleanup.push(election);

    await election.start();

    expect(
      metrics.counter('leader_election.elected.count', { group: 'group-a' }).get(),
    ).toBe(1);
  });

  it('increments leader_election.deposed.count{group} on stop()', async () => {
    const metrics = new MetricsRegistry('node-1');
    const { election } = makeElection(registry, 'node-1', 'group-b', metrics);
    cleanup.push(election);

    await election.start();
    await election.stop();

    expect(
      metrics.counter('leader_election.deposed.count', { group: 'group-b' }).get(),
    ).toBe(1);
  });

  it('does not register any leader_election.* metrics when no registry is passed', async () => {
    const metrics = new MetricsRegistry('node-1');
    const { election } = makeElection(registry, 'node-1', 'group-c'); // no metrics
    cleanup.push(election);

    await election.start();
    await election.stop();

    const names = metrics.getMetricNames();
    expect(names.filter((n) => n.startsWith('leader_election.'))).toHaveLength(0);
  });
});
