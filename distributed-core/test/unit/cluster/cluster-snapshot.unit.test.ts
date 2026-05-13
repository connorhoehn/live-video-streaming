/**
 * Unit tests for {@link Cluster.snapshot} (M5, v0.3.6).
 *
 * The aggregator is intended for postmortem use — it must NEVER throw, even
 * when sub-primitives haven't been started or aren't wired in. Each test
 * here exercises one degrade-gracefully axis.
 */

import { Cluster, ClusterConfig } from '../../../src/cluster/Cluster';
import { LifecycleAware } from '../../../src/common/LifecycleAware';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

function baseConfig(overrides: Partial<ClusterConfig> = {}): ClusterConfig {
  return {
    nodeId: `node-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'snapshot.topic',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    ...overrides,
  };
}

describe('Cluster.snapshot()', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns a structured snapshot before start() (no throw)', async () => {
    cluster = await Cluster.create(baseConfig());
    const snap = cluster.snapshot();
    expect(snap).toBeDefined();
    expect(typeof snap.timestamp).toBe('number');
    expect(snap.nodeId).toBe(cluster['_nodeId'] ?? snap.nodeId);
    expect(Array.isArray(snap.membership)).toBe(true);
    expect(Array.isArray(snap.ownership)).toBe(true);
    expect(Array.isArray(snap.locks)).toBe(true);
    expect(Array.isArray(snap.inflightRebalances)).toBe(true);
    expect(snap.walPosition).toBeNull();
    // No metrics registry passed in — degrades to null.
    expect(snap.metrics).toBeNull();
  });

  it('membership list is populated after start()', async () => {
    cluster = await Cluster.create(baseConfig({ nodeId: 'node-A' }));
    await cluster.start();
    const snap = cluster.snapshot();
    // Cluster.start() registers the local node into ClusterManager membership.
    expect(snap.membership.some((m) => m.id === 'node-A')).toBe(true);
  });

  it('ownership reflects router-claimed resources', async () => {
    cluster = await Cluster.create(baseConfig({ nodeId: 'node-B' }));
    await cluster.start();
    await cluster.router.claim('room-1');
    const snap = cluster.snapshot();
    const own = snap.ownership.find((o) => o.resourceId === 'room-1');
    expect(own).toBeDefined();
    expect(own!.ownerNodeId).toBe('node-B');
  });

  it('locks list contains DistributedLock-acquired entries with expiresAt', async () => {
    cluster = await Cluster.create(baseConfig({ nodeId: 'node-C', locks: { ttlMs: 30_000 } }));
    await cluster.start();
    const handle = await cluster.lock.tryAcquire('lock-X');
    expect(handle).not.toBeNull();
    const snap = cluster.snapshot();
    const found = snap.locks.find((l) => l.lockId === 'lock-X');
    expect(found).toBeDefined();
    expect(found!.ownerNodeId).toBe('node-C');
    expect(found!.expiresAt).toBeGreaterThan(Date.now());
  });

  it('omits __fence__:* sidecar entities from ownership and locks', async () => {
    cluster = await Cluster.create(baseConfig({ nodeId: 'node-D' }));
    await cluster.start();
    await cluster.lock.tryAcquire('lock-Y');
    const snap = cluster.snapshot();
    expect(snap.ownership.some((o) => o.resourceId.startsWith('__fence__:'))).toBe(false);
    expect(snap.locks.some((l) => l.lockId.startsWith('__fence__:'))).toBe(false);
  });

  it('metrics field is populated when a MetricsRegistry is wired in', async () => {
    const metrics = new MetricsRegistry('node-E');
    metrics.counter('test.counter').inc(3);
    cluster = await Cluster.create(baseConfig({ nodeId: 'node-E', metrics }));
    await cluster.start();
    const snap = cluster.snapshot();
    expect(snap.metrics).not.toBeNull();
    expect(snap.metrics!.metrics.some((s) => s.name === 'test.counter')).toBe(true);
  });

  it('inflightRebalances and walPosition are inert (Cluster facade does not wire them)', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    const snap = cluster.snapshot();
    expect(snap.inflightRebalances).toEqual([]);
    expect(snap.walPosition).toBeNull();
  });

  it('snapshot() can be called after stop() without throwing', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    await cluster.stop();
    expect(() => cluster.snapshot()).not.toThrow();
  });
});

describe('LifecycleAware contract', () => {
  it('Cluster declares LifecycleAware and exposes start/stop/isStarted', async () => {
    const cluster = await Cluster.create(baseConfig());
    // Structural check — implements LifecycleAware.
    const asLifecycle: LifecycleAware = cluster;
    expect(typeof asLifecycle.start).toBe('function');
    expect(typeof asLifecycle.stop).toBe('function');
    expect(typeof asLifecycle.isStarted).toBe('function');
    expect(asLifecycle.isStarted()).toBe(false);
    await cluster.start();
    expect(asLifecycle.isStarted()).toBe(true);
    await cluster.stop();
    expect(asLifecycle.isStarted()).toBe(false);
    InMemoryAdapter.clearRegistry();
  });
});
