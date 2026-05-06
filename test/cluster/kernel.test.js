/**
 * Unit tests for cluster/kernel distributed-core facade (hub#578).
 *
 * Tests kernel initialization, config validation, and error handling
 * for distributed-core Phase 0 integration.
 */

'use strict';

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('assert');
const Module = require('module');

describe('cluster/kernel', () => {
  let originalRequire;
  let mockCluster;
  let mockHashPlacement;

  beforeEach(() => {
    // Mock distributed-core module
    mockCluster = {
      create: mock.fn(async (config) => {
        return {
          nodeId: config.nodeId,
          topic: config.topic,
          pubsub: config.pubsub,
          registry: config.registry,
          placement: config.placement,
          metrics: config.metrics,
          logger: config.logger,
          start: async () => {},
          stop: async () => {},
        };
      }),
    };

    mockHashPlacement = mock.fn(function HashPlacement() {
      this.type = 'hash';
    });

    // Store original require
    originalRequire = Module.prototype.require;

    // Override require to inject mock
    Module.prototype.require = function (id) {
      if (id === 'distributed-core') {
        return {
          Cluster: mockCluster,
          HashPlacement: mockHashPlacement,
        };
      }
      return originalRequire.apply(this, arguments);
    };

    // Clear module cache
    delete require.cache[require.resolve('../../src/cluster/kernel')];
  });

  afterEach(() => {
    // Restore original require
    Module.prototype.require = originalRequire;
    // Clear module cache
    delete require.cache[require.resolve('../../src/cluster/kernel')];
  });

  describe('buildKernel happy path', () => {
    it('should build kernel with memory pubsub by default', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(kernel.nodeId, 'sfu1');
      assert.strictEqual(kernel.topic, 'live-video:cluster');
      assert.deepStrictEqual(kernel.pubsub, { type: 'memory' });
      assert.deepStrictEqual(kernel.registry, { type: 'memory' });
      assert.strictEqual(mockCluster.create.mock.calls.length, 1);
    });

    it('should build kernel with redis pubsub when specified', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
        pubsubType: 'redis',
        redisUrl: 'redis://localhost:6379',
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(kernel.nodeId, 'sfu1');
      assert.strictEqual(kernel.topic, 'live-video:cluster');
      assert.deepStrictEqual(kernel.pubsub, { type: 'redis', url: 'redis://localhost:6379' });
      assert.deepStrictEqual(kernel.registry, { type: 'memory' });
      assert.strictEqual(mockCluster.create.mock.calls.length, 1);
    });

    it('should use custom topic when provided', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
        topic: 'custom-topic',
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(kernel.topic, 'custom-topic');
    });

    it('should use DEFAULT_TOPIC when topic not provided', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(kernel.topic, buildKernel.DEFAULT_TOPIC);
      assert.strictEqual(buildKernel.DEFAULT_TOPIC, 'live-video:cluster');
    });

    it('should pass optional metricsRegistry to Cluster.create', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const mockMetrics = { register: {}, incCounter: () => {} };
      const config = {
        nodeId: 'sfu1',
        metricsRegistry: mockMetrics,
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(kernel.metrics, mockMetrics);
    });

    it('should pass optional logger to Cluster.create', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const mockLogger = { info: () => {}, warn: () => {}, error: () => {} };
      const config = {
        nodeId: 'sfu1',
        logger: mockLogger,
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(kernel.logger, mockLogger);
    });

    it('should create HashPlacement instance', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(mockHashPlacement.mock.calls.length, 1);
      assert.strictEqual(kernel.placement.type, 'hash');
    });
  });

  describe('buildKernel validation', () => {
    it('should throw when config is missing', async () => {
      const buildKernel = require('../../src/cluster/kernel');

      await assert.rejects(
        async () => buildKernel(),
        /config object is required/
      );
    });

    it('should throw when config is not an object', async () => {
      const buildKernel = require('../../src/cluster/kernel');

      await assert.rejects(
        async () => buildKernel('not-an-object'),
        /config object is required/
      );
    });

    it('should throw when config.nodeId is missing', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {};

      await assert.rejects(
        async () => buildKernel(config),
        /config\.nodeId is required/
      );
    });

    it('should throw when pubsubType is redis but redisUrl is missing', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
        pubsubType: 'redis',
      };

      await assert.rejects(
        async () => buildKernel(config),
        /config\.redisUrl is required when pubsubType is redis/
      );
    });
  });

  describe('distributed-core not installed', () => {
    it('should throw clear error when distributed-core missing', async () => {
      // Override require to simulate missing distributed-core
      Module.prototype.require = function (id) {
        if (id === 'distributed-core') {
          const err = new Error(`Cannot find module 'distributed-core'`);
          err.code = 'MODULE_NOT_FOUND';
          throw err;
        }
        return originalRequire.apply(this, arguments);
      };

      // Clear module cache to force re-require
      delete require.cache[require.resolve('../../src/cluster/kernel')];

      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
      };

      await assert.rejects(
        async () => buildKernel(config),
        /distributed-core not installed/
      );
    });
  });

  describe('return value', () => {
    it('should return Cluster instance with expected methods', async () => {
      const buildKernel = require('../../src/cluster/kernel');
      const config = {
        nodeId: 'sfu1',
      };

      const kernel = await buildKernel(config);

      assert.strictEqual(typeof kernel.start, 'function');
      assert.strictEqual(typeof kernel.stop, 'function');
      assert.strictEqual(kernel.nodeId, 'sfu1');
    });
  });

  describe('exported constants', () => {
    it('should export DEFAULT_TOPIC constant', () => {
      const buildKernel = require('../../src/cluster/kernel');

      assert.strictEqual(buildKernel.DEFAULT_TOPIC, 'live-video:cluster');
    });
  });
});
