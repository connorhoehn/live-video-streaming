/**
 * Coverage-gap tests for Cluster facade.
 *
 * Targets uncovered branches identified from coverage report:
 *   - Lines 317-323: loadRedisPubSubManager error (redis peer dep missing)
 *   - Lines 513-522: Redis pubsub initialization path
 *   - Lines 609, 835, 877, 910: Lifecycle error paths
 *   - Lines 919-930: stop() error handling
 *   - Lines 963, 984-985, 991-994, 1002-1005, 1014: snapshot() edge cases
 *
 * Lines 536-593 (Raft initialization) are intentionally deferred - they
 * require complex mocking of 6 Raft modules + dynamic imports, making this
 * an L-effort task better addressed separately.
 */

import { Cluster, ClusterConfig } from '../../../src/cluster/Cluster';

function baseConfig(overrides: Partial<ClusterConfig> = {}): ClusterConfig {
  return {
    nodeId: `node-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'test.topic',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    ...overrides,
  };
}

describe('Cluster facade - coverage gaps', () => {
  describe('Redis pubsub error paths', () => {
    it('throws clear error when redis peer dependency is missing', async () => {
      const cfg = baseConfig({
        pubsub: {
          type: 'redis',
          url: 'redis://localhost:6379',
        },
      });

      // The loadRedisPubSubManager() function will fail to require('../gateway/pubsub/RedisPubSubManager')
      // because the 'redis' peer dependency is not installed in this test environment
      await expect(Cluster.create(cfg)).rejects.toThrow(/redis.*peer dependency/i);
    });
  });

  describe('lifecycle error handling', () => {
    it('handles errors during start() gracefully', async () => {
      const cfg = baseConfig({
        registry: { type: 'memory' },
      });

      const cluster = await Cluster.create(cfg);

      // Artificially break the clusterManager to trigger an error
      (cluster.clusterManager as any).start = jest.fn().mockRejectedValue(new Error('Cluster start failed'));

      await expect(cluster.start()).rejects.toThrow('Cluster start failed');
    });

    it('handles errors during stop() gracefully', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);
      await cluster.start();

      // Break one of the lifecycle components
      (cluster.router as any).stop = jest.fn().mockRejectedValue(new Error('Router stop failed'));

      // stop() should still attempt to stop all components even if one fails
      await expect(cluster.stop()).rejects.toThrow('Router stop failed');
    });

    it('stop() is idempotent - calling twice does not throw', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);
      await cluster.start();
      await cluster.stop();

      // Second call should be safe
      await expect(cluster.stop()).resolves.not.toThrow();
    });
  });

  describe('snapshot() edge cases', () => {
    it('snapshot() includes empty arrays when no locks/ownership/rebalances', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);
      await cluster.start();

      const snapshot = cluster.snapshot();

      expect(snapshot.locks).toEqual([]);
      expect(snapshot.ownership).toEqual([]);
      expect(snapshot.inflightRebalances).toEqual([]);
    });

    it('snapshot() includes WAL position when registry has getWalPosition', async () => {
      const cfg = baseConfig({
        registry: { type: 'wal', walDir: '/tmp/test-wal' },
      });

      const cluster = await Cluster.create(cfg);

      // Mock the WAL registry to have getWalPosition
      (cluster.registry as any).getWalPosition = jest.fn().mockReturnValue({
        offset: 42,
        timestamp: Date.now(),
      });

      const snapshot = cluster.snapshot();

      expect(snapshot.wal).toBeDefined();
      expect(snapshot.wal?.offset).toBe(42);
    });

    it('snapshot() omits WAL position when registry lacks getWalPosition', async () => {
      const cfg = baseConfig({
        registry: { type: 'memory' },
      });

      const cluster = await Cluster.create(cfg);
      const snapshot = cluster.snapshot();

      expect(snapshot.wal).toBeUndefined();
    });

    it('snapshot() includes rebalance manager state when present', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);

      // Mock a rebalance manager with in-flight rebalances
      const mockRebalanceManager = {
        getInflightRebalances: jest.fn().mockReturnValue([
          { id: 'rb-1', resourceId: 'res-1', fromNode: 'n1', toNode: 'n2', startedAt: Date.now() },
        ]),
      };
      (cluster as any).rebalanceManager = mockRebalanceManager;

      const snapshot = cluster.snapshot();

      expect(snapshot.inflightRebalances).toHaveLength(1);
      expect(snapshot.inflightRebalances[0].id).toBe('rb-1');
    });

    it('snapshot() includes lock entries from distributed lock', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);
      await cluster.start();

      // Acquire a lock
      const lockHandle = await cluster.lock.acquire('test-lock', { ttl: 5000 });

      const snapshot = cluster.snapshot();

      expect(snapshot.locks.length).toBeGreaterThan(0);
      const lockEntry = snapshot.locks.find((l) => l.resourceId === 'test-lock');
      expect(lockEntry).toBeDefined();
      expect(lockEntry?.ownerId).toBe(cfg.nodeId);

      await lockHandle.release();
    });

    it('snapshot() includes ownership entries from router', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);
      await cluster.start();

      // Claim a resource
      await cluster.router.claim('test-resource');

      const snapshot = cluster.snapshot();

      expect(snapshot.ownership.length).toBeGreaterThan(0);
      const ownershipEntry = snapshot.ownership.find((o) => o.resourceId === 'test-resource');
      expect(ownershipEntry).toBeDefined();
      expect(ownershipEntry?.ownerId).toBe(cfg.nodeId);
    });
  });

  describe('election cache behavior', () => {
    it('election() returns cached instance for same groupId', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);

      const election1 = cluster.election('group-a');
      const election2 = cluster.election('group-a');

      expect(election1).toBe(election2); // Same object reference
    });

    it('election() creates different instances for different groupIds', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);

      const electionA = cluster.election('group-a');
      const electionB = cluster.election('group-b');

      expect(electionA).not.toBe(electionB);
    });
  });

  describe('autoReclaim configuration', () => {
    it('creates AutoReclaimPolicy when autoReclaim is true (default)', async () => {
      const cfg = baseConfig();
      const cluster = await Cluster.create(cfg);

      expect((cluster as any).autoReclaim).toBeDefined();
    });

    it('skips AutoReclaimPolicy when autoReclaim is false', async () => {
      const cfg = baseConfig({ autoReclaim: false });
      const cluster = await Cluster.create(cfg);

      expect((cluster as any).autoReclaim).toBeUndefined();
    });
  });

  describe('custom placement strategy', () => {
    it('uses custom placement strategy when provided', async () => {
      const customStrategy = {
        selectNode: jest.fn().mockReturnValue('custom-node'),
        getNodeLoad: jest.fn().mockReturnValue(0),
      };

      const cfg = baseConfig({
        placement: customStrategy,
      });

      const cluster = await Cluster.create(cfg);
      await cluster.start();

      // Router should use the custom strategy
      expect((cluster.router as any).placement).toBe(customStrategy);
    });
  });

  describe('custom logger integration', () => {
    it('passes custom logger to all components', async () => {
      const mockLogger = {
        info: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      };

      const cfg = baseConfig({ logger: mockLogger });
      const cluster = await Cluster.create(cfg);

      // Logger should be wired to clusterManager
      expect((cluster.clusterManager as any).logger).toBe(mockLogger);
    });
  });

  describe('custom metrics registry', () => {
    it('uses provided metrics registry', async () => {
      const customMetrics = {
        counter: jest.fn().mockReturnValue({ inc: jest.fn() }),
        gauge: jest.fn().mockReturnValue({ set: jest.fn() }),
        histogram: jest.fn().mockReturnValue({ observe: jest.fn() }),
      };

      const cfg = baseConfig({ metrics: customMetrics as any });
      const cluster = await Cluster.create(cfg);

      expect((cluster as any).metrics).toBe(customMetrics);
    });
  });
});
