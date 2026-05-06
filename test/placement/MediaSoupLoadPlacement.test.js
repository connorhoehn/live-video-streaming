/**
 * Unit tests for MediaSoupLoadPlacement strategy (hub#556).
 *
 * Tests the distributed-core PlacementStrategy adapter that selects nodes
 * based on SFU load (producers 5x, transports 2x, consumers 1x weight).
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const MediaSoupLoadPlacement = require('../../src/placement/MediaSoupLoadPlacement');

describe('MediaSoupLoadPlacement', () => {
  let strategy;

  beforeEach(() => {
    strategy = new MediaSoupLoadPlacement();
  });

  describe('updateNodeLoad and getNodeLoad', () => {
    it('should return 0 for unknown nodes', () => {
      assert.strictEqual(strategy.getNodeLoad('unknown-node'), 0);
    });

    it('should cache and retrieve updated load', () => {
      strategy.updateNodeLoad('node-1', 42);
      assert.strictEqual(strategy.getNodeLoad('node-1'), 42);
    });

    it('should overwrite previous load on update', () => {
      strategy.updateNodeLoad('node-1', 10);
      strategy.updateNodeLoad('node-1', 20);
      assert.strictEqual(strategy.getNodeLoad('node-1'), 20);
    });

    it('should expire stale entries (>30s)', () => {
      // Mock Date.now() to simulate time passage
      const originalNow = Date.now;
      let fakeTime = 1000000;
      Date.now = () => fakeTime;

      strategy.updateNodeLoad('node-1', 50);
      assert.strictEqual(strategy.getNodeLoad('node-1'), 50);

      // Advance time by 31 seconds
      fakeTime += 31000;
      assert.strictEqual(strategy.getNodeLoad('node-1'), 0);

      // Restore original Date.now
      Date.now = originalNow;
    });

    it('should not expire recent entries (<30s)', () => {
      const originalNow = Date.now;
      let fakeTime = 1000000;
      Date.now = () => fakeTime;

      strategy.updateNodeLoad('node-1', 50);
      fakeTime += 29000; // 29 seconds later
      assert.strictEqual(strategy.getNodeLoad('node-1'), 50);

      Date.now = originalNow;
    });
  });

  describe('selectNode', () => {
    it('should return localNodeId when candidates is empty', () => {
      const selected = strategy.selectNode('resource-1', 'local', []);
      assert.strictEqual(selected, 'local');
    });

    it('should select node with lowest load', () => {
      strategy.updateNodeLoad('node-1', 100);
      strategy.updateNodeLoad('node-2', 50);
      strategy.updateNodeLoad('node-3', 75);

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'node-2', 'node-3']);
      assert.strictEqual(selected, 'node-2');
    });

    it('should treat unknown nodes as load 0 (optimistic)', () => {
      strategy.updateNodeLoad('node-1', 100);
      // node-2 is unknown, should be treated as load 0

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'node-2']);
      assert.strictEqual(selected, 'node-2');
    });

    it('should prefer localNodeId on tie', () => {
      strategy.updateNodeLoad('node-1', 50);
      strategy.updateNodeLoad('local', 50);
      strategy.updateNodeLoad('node-3', 50);

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'local', 'node-3']);
      assert.strictEqual(selected, 'local');
    });

    it('should handle all nodes having same load', () => {
      strategy.updateNodeLoad('node-1', 100);
      strategy.updateNodeLoad('node-2', 100);

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'node-2']);
      // First one wins if no localNodeId in candidates
      assert.strictEqual(selected, 'node-1');
    });

    it('should select localNodeId if it has lowest load', () => {
      strategy.updateNodeLoad('node-1', 100);
      strategy.updateNodeLoad('local', 10);

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'local']);
      assert.strictEqual(selected, 'local');
    });

    it('should handle mix of known and unknown nodes', () => {
      strategy.updateNodeLoad('node-1', 200);
      // node-2 unknown (load 0)
      strategy.updateNodeLoad('node-3', 150);

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'node-2', 'node-3']);
      assert.strictEqual(selected, 'node-2');
    });

    it('should work with expired node loads (treat as unknown)', () => {
      const originalNow = Date.now;
      let fakeTime = 1000000;
      Date.now = () => fakeTime;

      strategy.updateNodeLoad('node-1', 50);
      strategy.updateNodeLoad('node-2', 100);

      // Expire node-1
      fakeTime += 31000;

      const selected = strategy.selectNode('resource-1', 'local', ['node-1', 'node-2']);
      // node-1 expired (load 0), node-2 has load 100 → select node-1
      assert.strictEqual(selected, 'node-1');

      Date.now = originalNow;
    });
  });
});
