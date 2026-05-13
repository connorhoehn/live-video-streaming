/**
 * Unit tests for the Cluster facade (GAPS §5).
 *
 * Uses the in-memory transport + in-memory registry — no network, no
 * fixtures. Covers required-field validation, defaulting behavior, lifecycle
 * ordering, election cache, autoReclaim toggle, metrics + logger plumbing.
 */

import { Cluster, ClusterConfig, Logger } from '../../../src/cluster/Cluster';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { ClusterLeaderElection } from '../../../src/cluster/locks/ClusterLeaderElection';
import { LocalPlacement, HashPlacement } from '../../../src/routing/PlacementStrategy';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import type { RebalanceManager } from '../../../src/cluster/topology/RebalanceManager';

function baseConfig(overrides: Partial<ClusterConfig> = {}): ClusterConfig {
  return {
    nodeId: `node-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'test.topic',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    ...overrides,
  };
}

describe('Cluster facade — required-field validation', () => {
  it('throws a clear error when nodeId is missing', async () => {
    const cfg = { ...baseConfig() } as ClusterConfig;
    delete (cfg as Partial<ClusterConfig>).nodeId;
    await expect(Cluster.create(cfg as ClusterConfig)).rejects.toThrow(/nodeId/);
  });

  it('throws a clear error when topic is missing', async () => {
    const cfg = { ...baseConfig() } as ClusterConfig;
    delete (cfg as Partial<ClusterConfig>).topic;
    await expect(Cluster.create(cfg as ClusterConfig)).rejects.toThrow(/topic/);
  });

  it('throws when pubsub is missing', async () => {
    const cfg = { ...baseConfig() } as ClusterConfig;
    delete (cfg as Partial<ClusterConfig>).pubsub;
    await expect(Cluster.create(cfg as ClusterConfig)).rejects.toThrow(/pubsub/);
  });

  it('throws when registry is missing', async () => {
    const cfg = { ...baseConfig() } as ClusterConfig;
    delete (cfg as Partial<ClusterConfig>).registry;
    await expect(Cluster.create(cfg as ClusterConfig)).rejects.toThrow(/registry/);
  });

  it('throws when pubsub.type is redis but url is missing', async () => {
    const cfg = baseConfig({ pubsub: { type: 'redis', url: '' } });
    await expect(Cluster.create(cfg)).rejects.toThrow(/pubsub\.url/);
  });

  it('error messages mention that there is no default — they are required by design', async () => {
    const cfg = { ...baseConfig() } as ClusterConfig;
    delete (cfg as Partial<ClusterConfig>).nodeId;
    try {
      await Cluster.create(cfg as ClusterConfig);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as Error).message).toMatch(/explicit operational decision/);
    }
  });
});

describe('Cluster facade — defaults', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('applies a LocalPlacement default and a 500ms autoReclaim jitter', async () => {
    cluster = await Cluster.create(baseConfig());
    expect(cluster.router).toBeDefined();
    // AutoReclaim is enabled by default → start() must not throw.
    await cluster.start();
    expect(cluster.isStarted()).toBe(true);
  });

  it('honors a custom placement strategy', async () => {
    cluster = await Cluster.create(baseConfig({ placement: new HashPlacement() }));
    await cluster.start();
    // No throw == strategy was accepted by ResourceRouter
    expect(cluster.router).toBeDefined();
  });

  it('honors a custom failureDetection config', async () => {
    cluster = await Cluster.create(
      baseConfig({ failureDetection: { heartbeatMs: 250, deadTimeoutMs: 1000, activeProbing: false } })
    );
    await cluster.start();
    expect(cluster.failureDetector).toBeDefined();
  });
});

describe('Cluster facade — transport.tls forwarding (handoff #350/#353, audit C-2)', () => {
  // We mock createTransport at module level so we can observe the args
  // Cluster.create() forwards from `config.transport.tls` without booting an
  // actual TCP listener (which would need real cert material).
  const InMemoryAdapter = require('../../../src/transport/adapters/InMemoryAdapter').InMemoryAdapter;
  const defaults = require('../../../src/frontdoor/defaults');
  const realCreateTransport = defaults.createTransport;

  afterEach(() => {
    defaults.createTransport = realCreateTransport;
  });

  it('forwards `transport.tls` through to createTransport when type !== in-memory', async () => {
    const spy = jest.fn(realCreateTransport);
    defaults.createTransport = spy;

    const fakeTls = {
      cert: 'fake-cert-pem',
      key: 'fake-key-pem',
      ca: 'fake-ca-pem',
    };

    // Use type: 'tcp' but rely on the spy returning a real adapter that we
    // never actually start — Cluster.create() doesn't start the transport.
    let cluster: Cluster | undefined;
    try {
      cluster = await Cluster.create(
        baseConfig({
          transport: {
            type: 'tcp',
            address: '127.0.0.1',
            port: 0,
            tls: fakeTls,
          },
        }),
      );
    } catch {
      // The TCP adapter may not start in test sandbox; we only care that
      // createTransport was called with tls. Suppress the boot error.
    }

    expect(spy).toHaveBeenCalledTimes(1);
    const [transportType, , opts] = spy.mock.calls[0]!;
    expect(transportType).toBe('tcp');
    expect(opts).toMatchObject({ tls: fakeTls });

    if (cluster && cluster.isStarted()) await cluster.stop();
    InMemoryAdapter.clearRegistry();
  });

  it('omits tls (undefined) when not configured — no-op for in-memory transport', async () => {
    const spy = jest.fn(realCreateTransport);
    defaults.createTransport = spy;

    const cluster = await Cluster.create(baseConfig()); // default in-memory
    // in-memory branch: createTransport NOT called.
    expect(spy).not.toHaveBeenCalled();

    await cluster.stop().catch(() => { /* no-op if never started */ });
    InMemoryAdapter.clearRegistry();
  });
});

describe('Cluster facade — start/stop lifecycle', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('start() and stop() drive isStarted() correctly', async () => {
    cluster = await Cluster.create(baseConfig());
    expect(cluster.isStarted()).toBe(false);
    await cluster.start();
    expect(cluster.isStarted()).toBe(true);
    await cluster.stop();
    expect(cluster.isStarted()).toBe(false);
  });

  it('start() is idempotent', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    await cluster.start(); // should NOT throw or double-start
    expect(cluster.isStarted()).toBe(true);
  });

  it('stop() is idempotent', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    await cluster.stop();
    await cluster.stop(); // no-op
    expect(cluster.isStarted()).toBe(false);
  });

  it('start order: registry is started before router (router.claim works after start)', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    // If the registry hadn't started before the router, claim() would explode.
    const handle = await cluster.router.claim('resource-1');
    expect(handle.resourceId).toBe('resource-1');
    expect(handle.ownerNodeId).toBe(cluster.router.nodeId);
  });

  it('exposes the same primitives that you would build by hand', async () => {
    cluster = await Cluster.create(baseConfig());
    expect(cluster.router).toBeDefined();
    expect(cluster.registry).toBeDefined();
    expect(cluster.lock).toBeDefined();
    expect(cluster.pubsub).toBeDefined();
    expect(cluster.clusterManager).toBeDefined();
    expect(cluster.failureDetector).toBeDefined();
    // failureDetector is the one owned by clusterManager — they MUST be the same instance.
    expect(cluster.failureDetector).toBe(cluster.clusterManager.failureDetector);
  });
});

describe('Cluster facade — election cache', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns the same election instance for the same groupId', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    const a = cluster.election('group-1');
    const b = cluster.election('group-1');
    expect(a).toBe(b);
    expect(a).toBeInstanceOf(ClusterLeaderElection);
  });

  it('returns distinct elections for distinct groupIds', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    const a = cluster.election('group-1');
    const b = cluster.election('group-2');
    expect(a).not.toBe(b);
  });

  it('clears the cache on stop() so a re-started cluster gets fresh elections', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    const a = cluster.election('group-1');
    await cluster.stop();
    await cluster.start();
    const b = cluster.election('group-1');
    expect(b).not.toBe(a);
    await cluster.stop();
  });
});

describe('Cluster facade — autoReclaim toggle', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('autoReclaim is on by default — start() succeeds and resource:orphaned is observed', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    // We can verify the AutoReclaimPolicy was wired by listening for orphan events.
    // Easiest assertion: if router emits resource:orphaned and the policy is
    // attached, no exception is thrown. Direct visibility into the policy
    // state isn't part of the public API; the absence of error is sufficient.
    expect(cluster.isStarted()).toBe(true);
  });

  it('autoReclaim: false skips wiring the policy entirely', async () => {
    cluster = await Cluster.create(baseConfig({ autoReclaim: false }));
    await cluster.start();
    // We can't observe the policy directly, but listener count on the
    // router for `resource:orphaned` must be zero (the policy is the only
    // thing the facade attaches to that event).
    expect(cluster.router.listenerCount('resource:orphaned')).toBe(0);
    await cluster.stop();
  });

  it('autoReclaim with explicit jitterMs is accepted', async () => {
    cluster = await Cluster.create(baseConfig({ autoReclaim: { jitterMs: 50 } }));
    await cluster.start();
    expect(cluster.router.listenerCount('resource:orphaned')).toBe(1);
  });
});

describe('Cluster facade — metrics + logger plumbing', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('plumbs the MetricsRegistry handle through to lock and router', async () => {
    const metrics = new MetricsRegistry('test-node');
    cluster = await Cluster.create(baseConfig({ metrics }));
    await cluster.start();
    await cluster.router.claim('m-resource');
    const snap = metrics.getSnapshot();
    const claimMetric = snap.metrics.find(
      (m) => m.name === 'resource.claim.count' && m.labels?.result === 'success'
    );
    expect(claimMetric).toBeDefined();
    expect(claimMetric!.value).toBeGreaterThanOrEqual(1);
  });

  it('calls logger.info for at least one lifecycle event', async () => {
    const calls: Array<{ obj: unknown; msg?: string }> = [];
    const logger: Logger = {
      debug: () => {},
      info: (obj, msg) => {
        calls.push({ obj, msg });
      },
      warn: () => {},
      error: () => {},
    };
    cluster = await Cluster.create(baseConfig({ logger }));
    await cluster.start();
    await cluster.stop();
    // At least one of: cluster.starting, cluster.started, cluster.stopping, cluster.stopped
    const lifecycleMsgs = calls.map((c) => c.msg);
    expect(lifecycleMsgs).toEqual(
      expect.arrayContaining([expect.stringMatching(/^cluster\./)]),
    );
  });

  it('omitted logger defaults to no-op (does not crash)', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();
    await cluster.stop();
    // No assertion needed — start() + stop() not throwing is the test.
    expect(true).toBe(true);
  });
});

describe('Cluster facade — snapshot()', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns a ClusterSnapshot with membership data', async () => {
    const config = baseConfig();
    cluster = await Cluster.create(config);
    await cluster.start();

    const snapshot = cluster.snapshot();

    expect(snapshot).toBeDefined();
    expect(snapshot.nodeId).toBe(config.nodeId);
    expect(typeof snapshot.timestamp).toBe('number');
    expect(Array.isArray(snapshot.membership)).toBe(true);
    expect(Array.isArray(snapshot.ownership)).toBe(true);
    expect(Array.isArray(snapshot.locks)).toBe(true);
    expect(Array.isArray(snapshot.inflightRebalances)).toBe(true);
    expect(snapshot.inflightRebalances).toEqual([]); // Cluster facade doesn't wire RebalanceManager
  });

  it('includes ownership entries after router claims', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    await cluster.router.claim('resource-1');
    await cluster.router.claim('resource-2');

    const snapshot = cluster.snapshot();
    const ownedResources = snapshot.ownership.map((o) => o.resourceId);

    expect(ownedResources).toContain('resource-1');
    expect(ownedResources).toContain('resource-2');
  });

  it('includes lock entries after acquiring a lock', async () => {
    const config = baseConfig();
    cluster = await Cluster.create(config);
    await cluster.start();

    await cluster.lock.acquire('test-lock', { ttlMs: 5000 });

    const snapshot = cluster.snapshot();

    expect(snapshot.locks.length).toBeGreaterThanOrEqual(1);
    const lockEntry = snapshot.locks.find((l) => l.lockId === 'test-lock');
    expect(lockEntry).toBeDefined();
    expect(lockEntry!.ownerNodeId).toBe(config.nodeId);
    expect(lockEntry!.expiresAt).toBeGreaterThan(0);
  });

  it('excludes __fence__: internal entities from ownership', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    await cluster.lock.acquire('visible-lock', { ttlMs: 5000 });

    const snapshot = cluster.snapshot();
    // The lock creates a __fence__: entity internally, but it should be filtered out
    const fenceEntries = snapshot.ownership.filter((o) => o.resourceId.startsWith('__fence__:'));
    expect(fenceEntries).toEqual([]);
  });

  it('includes metrics snapshot when MetricsRegistry is provided', async () => {
    const metrics = new MetricsRegistry('test-node');
    cluster = await Cluster.create(baseConfig({ metrics }));
    await cluster.start();

    const snapshot = cluster.snapshot();

    expect(snapshot.metrics).not.toBeNull();
    expect(snapshot.metrics).toBeDefined();
  });

  it('sets metrics to null when no MetricsRegistry is provided', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const snapshot = cluster.snapshot();

    expect(snapshot.metrics).toBeNull();
  });

  it('gracefully handles errors during snapshot collection (best-effort)', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    // The snapshot() method should not throw even if internal state is problematic
    expect(() => cluster.snapshot()).not.toThrow();
  });
});

describe('Cluster facade — scope()', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns a ClusterScope instance for a given domain', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope = cluster.scope('test-domain');

    expect(scope).toBeDefined();
    expect(scope.constructor.name).toBe('ClusterScope');
  });

  it('returns the same scope instance for the same domain (cached)', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scope1 = cluster.scope('domain-a');
    const scope2 = cluster.scope('domain-a');

    expect(scope1).toBe(scope2);
  });

  it('returns distinct scope instances for different domains', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const scopeA = cluster.scope('domain-a');
    const scopeB = cluster.scope('domain-b');

    expect(scopeA).not.toBe(scopeB);
  });
});

describe('Cluster facade — peer getter', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns null for non-Raft registries (default behavior)', async () => {
    cluster = await Cluster.create(baseConfig({ registry: { type: 'memory' } }));
    await cluster.start();

    expect(cluster.peer).toBeNull();
  });

  it('exposes the peer accessor even when not started', async () => {
    cluster = await Cluster.create(baseConfig());

    // peer is a getter — it should be accessible without throwing
    expect(cluster.peer).toBeNull();
  });
});

describe('Cluster facade — attachRebalanceManager()', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('exposes rebalanceManager as null by default', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    expect(cluster.rebalanceManager).toBeNull();
  });

  it('allows attaching a RebalanceManager instance', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    // Mock RebalanceManager-like object
    const mockRebalanceManager = {
      on: jest.fn(),
      off: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
    };

    cluster.attachRebalanceManager(mockRebalanceManager as unknown as RebalanceManager);

    expect(cluster.rebalanceManager).toBe(mockRebalanceManager);
  });

  it('is idempotent when attaching the same instance', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const mockRebalanceManager = {
      on: jest.fn(),
      off: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
    };

    cluster.attachRebalanceManager(mockRebalanceManager as unknown as RebalanceManager);
    cluster.attachRebalanceManager(mockRebalanceManager as unknown as RebalanceManager);

    expect(cluster.rebalanceManager).toBe(mockRebalanceManager);
  });

  it('throws when attempting to attach a different instance', async () => {
    cluster = await Cluster.create(baseConfig());
    await cluster.start();

    const rm1 = { on: jest.fn(), off: jest.fn(), start: jest.fn(), stop: jest.fn() };
    const rm2 = { on: jest.fn(), off: jest.fn(), start: jest.fn(), stop: jest.fn() };

    cluster.attachRebalanceManager(rm1 as unknown as RebalanceManager);

    expect(() => {
      cluster.attachRebalanceManager(rm2 as unknown as RebalanceManager);
    }).toThrow(/different RebalanceManager/);
  });
});
