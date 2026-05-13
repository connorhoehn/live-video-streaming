import { EventEmitter } from 'events';
import { ResourceRouter } from '../../../src/routing/ResourceRouter';
import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import { MembershipEntry } from '../../../src/cluster/types';
import type { ClusterManager } from '../../../src/cluster/ClusterManager';

/**
 * M8 (audit 2026-04-27) — verify that ResourceRouter.getCluster() returns the
 * exact ClusterManager instance wired in via the constructor and that the
 * reference is stable across calls. This getter replaces a private-state
 * cast (`(router as unknown as { cluster: any }).cluster`) used by
 * RebalancePolicy and is now part of the public API.
 */

function makeClusterStub(localNodeId: string): ClusterManager {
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

  const stub = {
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
  };
  return stub as unknown as ClusterManager;
}

describe('ResourceRouter.getCluster()', () => {
  const created: ResourceRouter[] = [];

  afterEach(async () => {
    for (const r of created.splice(0)) {
      await r.stop();
    }
  });

  it('returns the ClusterManager wired in via the constructor', async () => {
    const cluster = makeClusterStub('node-1');
    const registry = EntityRegistryFactory.createMemory('node-1', {
      enableTestMode: true,
    });
    const router = new ResourceRouter('node-1', registry, cluster);
    created.push(router);
    await router.start();

    expect(router.getCluster()).toBe(cluster);
  });

  it('returns the same reference across repeated calls', async () => {
    const cluster = makeClusterStub('node-1');
    const registry = EntityRegistryFactory.createMemory('node-1', {
      enableTestMode: true,
    });
    const router = new ResourceRouter('node-1', registry, cluster);
    created.push(router);
    await router.start();

    const first = router.getCluster();
    const second = router.getCluster();
    const third = router.getCluster();

    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(first).toBe(cluster);
  });

  it('keeps returning the same cluster instance after stop()/start() cycles', async () => {
    const cluster = makeClusterStub('node-1');
    const registry = EntityRegistryFactory.createMemory('node-1', {
      enableTestMode: true,
    });
    const router = new ResourceRouter('node-1', registry, cluster);
    created.push(router);

    await router.start();
    const before = router.getCluster();
    await router.stop();
    const afterStop = router.getCluster();
    await router.start();
    const afterRestart = router.getCluster();

    expect(before).toBe(cluster);
    expect(afterStop).toBe(cluster);
    expect(afterRestart).toBe(cluster);
  });
});
