/**
 * Unit tests for src/cluster/metrics-bridge.js
 *
 * Run with: node test/metrics-bridge.test.js
 */

const assert = require('assert');
const {
  updateClusterMetrics,
  statusToValue,
  STATUS_ALIVE,
  STATUS_SUSPECT,
  STATUS_DEAD
} = require('../src/cluster/metrics-bridge');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

async function runTests() {
  console.log('metrics-bridge');

  // statusToValue tests
test('statusToValue maps ALIVE to 2', () => {
  assert.strictEqual(statusToValue('ALIVE'), STATUS_ALIVE);
  assert.strictEqual(statusToValue('alive'), STATUS_ALIVE);
  assert.strictEqual(statusToValue('Alive'), STATUS_ALIVE);
});

test('statusToValue maps SUSPECT to 1', () => {
  assert.strictEqual(statusToValue('SUSPECT'), STATUS_SUSPECT);
  assert.strictEqual(statusToValue('suspect'), STATUS_SUSPECT);
});

test('statusToValue maps DEAD to 0', () => {
  assert.strictEqual(statusToValue('DEAD'), STATUS_DEAD);
  assert.strictEqual(statusToValue('dead'), STATUS_DEAD);
});

test('statusToValue defaults unknown statuses to ALIVE', () => {
  assert.strictEqual(statusToValue('UNKNOWN'), STATUS_ALIVE);
  assert.strictEqual(statusToValue(''), STATUS_ALIVE);
  assert.strictEqual(statusToValue(null), STATUS_ALIVE);
  assert.strictEqual(statusToValue(undefined), STATUS_ALIVE);
  assert.strictEqual(statusToValue(42), STATUS_ALIVE);
});

test('exported constants have correct values', () => {
  assert.strictEqual(STATUS_ALIVE, 2);
  assert.strictEqual(STATUS_SUSPECT, 1);
  assert.strictEqual(STATUS_DEAD, 0);
});

// updateClusterMetrics tests
await asyncTest('returns none source when clusterMetrics missing', async () => {
  const result = await updateClusterMetrics({});
  assert.strictEqual(result.source, 'none');
  assert.strictEqual(result.memberCount, 0);
});

await asyncTest('prefers kernel over Redis', async () => {
  const mockKernel = {
    clusterManager: {
      getMembership() {
        return new Map([
          ['node1', { id: 'node1', status: 'ALIVE' }],
          ['node2', { id: 'node2', status: 'SUSPECT' }]
        ]);
      }
    }
  };
  const mockRedis = {
    async getActiveNodes() {
      return [{ id: 'redis-node1' }];
    }
  };
  const calls = [];
  const mockMetrics = {
    setClusterSize(n) { calls.push(['setClusterSize', n]); },
    setMemberStatus(id, status) { calls.push(['setMemberStatus', id, status]); },
    setOwnedLocally(n) { calls.push(['setOwnedLocally', n]); }
  };

  const result = await updateClusterMetrics({
    kernel: mockKernel,
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'kernel');
  assert.strictEqual(result.memberCount, 2);
  assert.deepStrictEqual(calls, [
    ['setClusterSize', 2],
    ['setMemberStatus', 'node1', 2],
    ['setMemberStatus', 'node2', 1]
  ]);
});

await asyncTest('falls back to Redis when kernel unavailable', async () => {
  const mockRedis = {
    async getActiveNodes() {
      return [
        { id: 'redis-node1' },
        { id: 'redis-node2' },
        { id: 'redis-node3' }
      ];
    }
  };
  const calls = [];
  const mockMetrics = {
    setClusterSize(n) { calls.push(['setClusterSize', n]); },
    setMemberStatus(id, status) { calls.push(['setMemberStatus', id, status]); },
    setOwnedLocally(n) { calls.push(['setOwnedLocally', n]); }
  };

  const result = await updateClusterMetrics({
    kernel: null,
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'redis');
  assert.strictEqual(result.memberCount, 3);
  assert.deepStrictEqual(calls, [
    ['setClusterSize', 3],
    ['setMemberStatus', 'redis-node1', 2],
    ['setMemberStatus', 'redis-node2', 2],
    ['setMemberStatus', 'redis-node3', 2]
  ]);
});

await asyncTest('returns none when both kernel and Redis unavailable', async () => {
  const mockMetrics = {
    setClusterSize() {},
    setMemberStatus() {},
    setOwnedLocally() {}
  };

  const result = await updateClusterMetrics({
    kernel: null,
    redisMesh: null,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'none');
  assert.strictEqual(result.memberCount, 0);
});

await asyncTest('calls setOwnedLocally when channelOwnership available', async () => {
  const mockKernel = {
    clusterManager: {
      getMembership() {
        return new Map([['node1', { id: 'node1', status: 'ALIVE' }]]);
      }
    }
  };
  const mockOwnership = {
    list() {
      return ['arn:ch:1', 'arn:ch:2', 'arn:ch:3'];
    }
  };
  const calls = [];
  const mockMetrics = {
    setClusterSize(n) { calls.push(['setClusterSize', n]); },
    setMemberStatus(id, status) { calls.push(['setMemberStatus', id, status]); },
    setOwnedLocally(n) { calls.push(['setOwnedLocally', n]); }
  };

  await updateClusterMetrics({
    kernel: mockKernel,
    channelOwnership: mockOwnership,
    clusterMetrics: mockMetrics
  });

  const ownedCall = calls.find(c => c[0] === 'setOwnedLocally');
  assert.ok(ownedCall, 'setOwnedLocally should be called');
  assert.strictEqual(ownedCall[1], 3);
});

await asyncTest('does not throw when channelOwnership.list() throws', async () => {
  const mockKernel = {
    clusterManager: {
      getMembership() {
        return new Map([['node1', { id: 'node1', status: 'ALIVE' }]]);
      }
    }
  };
  const mockOwnership = {
    list() {
      throw new Error('ownership error');
    }
  };
  const mockMetrics = {
    setClusterSize() {},
    setMemberStatus() {},
    setOwnedLocally() {}
  };

  // Should not throw
  const result = await updateClusterMetrics({
    kernel: mockKernel,
    channelOwnership: mockOwnership,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'kernel');
  assert.strictEqual(result.memberCount, 1);
});

await asyncTest('handles kernel with missing clusterManager', async () => {
  const mockRedis = {
    async getActiveNodes() {
      return [{ id: 'fallback-node' }];
    }
  };
  const mockMetrics = {
    setClusterSize() {},
    setMemberStatus() {},
    setOwnedLocally() {}
  };

  const result = await updateClusterMetrics({
    kernel: {},
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'redis');
});

await asyncTest('handles kernel with missing getMembership method', async () => {
  const mockKernel = {
    clusterManager: {}
  };
  const mockRedis = {
    async getActiveNodes() {
      return [{ id: 'fallback-node' }];
    }
  };
  const mockMetrics = {
    setClusterSize() {},
    setMemberStatus() {},
    setOwnedLocally() {}
  };

  const result = await updateClusterMetrics({
    kernel: mockKernel,
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'redis');
});

await asyncTest('filters out members without id from kernel', async () => {
  const mockKernel = {
    clusterManager: {
      getMembership() {
        return new Map([
          ['node1', { id: 'node1', status: 'ALIVE' }],
          ['invalid', { status: 'ALIVE' }],
          ['node2', { id: 'node2', status: 'DEAD' }]
        ]);
      }
    }
  };
  const calls = [];
  const mockMetrics = {
    setClusterSize(n) { calls.push(['setClusterSize', n]); },
    setMemberStatus(id, status) { calls.push(['setMemberStatus', id, status]); },
    setOwnedLocally(n) { calls.push(['setOwnedLocally', n]); }
  };

  const result = await updateClusterMetrics({
    kernel: mockKernel,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.memberCount, 2);
  assert.deepStrictEqual(calls, [
    ['setClusterSize', 2],
    ['setMemberStatus', 'node1', 2],
    ['setMemberStatus', 'node2', 0]
  ]);
});

await asyncTest('filters out members without id from Redis', async () => {
  const mockRedis = {
    async getActiveNodes() {
      return [
        { id: 'node1' },
        { nodeId: 'node2' },
        {},
        { id: 'node3' }
      ];
    }
  };
  const calls = [];
  const mockMetrics = {
    setClusterSize(n) { calls.push(['setClusterSize', n]); },
    setMemberStatus(id, status) { calls.push(['setMemberStatus', id, status]); },
    setOwnedLocally(n) { calls.push(['setOwnedLocally', n]); }
  };

  const result = await updateClusterMetrics({
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.memberCount, 3);
  assert.deepStrictEqual(calls, [
    ['setClusterSize', 3],
    ['setMemberStatus', 'node1', 2],
    ['setMemberStatus', 'node2', 2],
    ['setMemberStatus', 'node3', 2]
  ]);
});

await asyncTest('handles Redis returning null', async () => {
  const mockRedis = {
    async getActiveNodes() {
      return null;
    }
  };
  const mockMetrics = {
    setClusterSize() {},
    setMemberStatus() {},
    setOwnedLocally() {}
  };

  const result = await updateClusterMetrics({
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  // Redis returns null, which readRedisMembers converts to [] via (nodes || [])
  // Empty array is truthy, so source is 'redis' with 0 members
  assert.strictEqual(result.source, 'redis');
  assert.strictEqual(result.memberCount, 0);
});

await asyncTest('handles kernel membership.values not being a function', async () => {
  const mockKernel = {
    clusterManager: {
      getMembership() {
        return { values: 'not-a-function' };
      }
    }
  };
  const mockRedis = {
    async getActiveNodes() {
      return [{ id: 'fallback' }];
    }
  };
  const mockMetrics = {
    setClusterSize() {},
    setMemberStatus() {},
    setOwnedLocally() {}
  };

  const result = await updateClusterMetrics({
    kernel: mockKernel,
    redisMesh: mockRedis,
    clusterMetrics: mockMetrics
  });

  assert.strictEqual(result.source, 'redis');
});

  if (process.exitCode === 1) {
    console.log('\nmetrics-bridge.test.js: FAILED');
  } else {
    console.log('metrics-bridge.test.js: passed');
  }
}

runTests().catch(err => {
  console.error('Test runner failed:', err);
  process.exit(1);
});
