/**
 * Integration tests for GET /api/cluster/snapshot.
 *
 * Validates:
 *   1. Kernel-sourced members (ALIVE/SUSPECT/DEAD statuses)
 *   2. Redis fallback when kernel unavailable
 *   3. Empty-member source="none" fallback
 *   4. dcore_* metric aggregation (owned/orphaned/duplicate-claim/lock counts)
 *   5. CORS headers + Cache-Control
 *   6. Stable JSON shape per module doc (lines 8-17)
 */

const assert = require('assert');
const snapshotHandler = require('../src/api/cluster/snapshot');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    setHeader(k, v) { headers[k] = v; },
    getHeader(k) { return headers[k]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
  };
  return res;
}

function makeReq() {
  return { method: 'GET', url: '/api/cluster/snapshot' };
}

function mockKernel({ members = null } = {}) {
  if (!members) return null;
  return {
    clusterManager: {
      getMembership() {
        return {
          values() {
            return members;
          },
        };
      },
    },
  };
}

function mockRedisMesh({ nodes = null, throwError = false } = {}) {
  if (throwError) {
    return {
      async getActiveNodes() {
        throw new Error('redis unavailable');
      },
    };
  }
  if (!nodes) return null;
  return {
    async getActiveNodes() {
      return nodes;
    },
  };
}

function mockClusterMetrics({ values = {} } = {}) {
  const metrics = [
    {
      name: 'dcore_router_owned_locally',
      values: [{ value: values.owned || 0 }],
    },
    {
      name: 'dcore_router_orphaned_total',
      values: [{ value: values.orphaned || 0 }],
    },
    {
      name: 'dcore_router_duplicate_claim_total',
      values: [{ value: values.duplicate || 0 }],
    },
    {
      name: 'dcore_lock_held_locally',
      values: [{ value: values.locks || 0 }],
    },
  ];
  return {
    register: {
      async getMetricsAsJSON() {
        return metrics;
      },
    },
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testKernelSourcedMembers() {
  console.log('  Kernel-sourced members with mixed statuses');
  const deps = {
    kernel: mockKernel({
      members: [
        { id: 'node-a', status: 'ALIVE' },
        { id: 'node-b', status: 'SUSPECT' },
        { id: 'node-c', status: 'DEAD' },
      ],
    }),
    clusterMetrics: mockClusterMetrics({
      values: { owned: 42, orphaned: 3, duplicate: 1, locks: 2 },
    }),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200, 'expected 200');
  assert.strictEqual(res.body.source, 'kernel', 'expected kernel source');
  assert.strictEqual(res.body.members.length, 3, 'expected 3 members');
  assert.strictEqual(res.body.members[0].nodeId, 'node-a');
  assert.strictEqual(res.body.members[0].status, 'ALIVE');
  assert.strictEqual(res.body.members[1].nodeId, 'node-b');
  assert.strictEqual(res.body.members[1].status, 'SUSPECT');
  assert.strictEqual(res.body.members[2].nodeId, 'node-c');
  assert.strictEqual(res.body.members[2].status, 'DEAD');
  assert.strictEqual(res.body.ownedLocally, 42);
  assert.strictEqual(res.body.orphanedTotal, 3);
  assert.strictEqual(res.body.duplicateClaimTotal, 1);
  assert.strictEqual(res.body.lockHeldLocally, 2);
  assert.ok(res.body.ts, 'expected timestamp');
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(res.body.ts), 'expected ISO8601 timestamp');
}

async function testRedisFallbackWhenKernelUnavailable() {
  console.log('  Redis fallback when kernel unavailable');
  const deps = {
    kernel: null,
    redisMesh: mockRedisMesh({
      nodes: [
        { id: 'redis-node-1' },
        { nodeId: 'redis-node-2' },
      ],
    }),
    clusterMetrics: mockClusterMetrics({
      values: { owned: 10, orphaned: 0, duplicate: 0, locks: 1 },
    }),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.source, 'redis', 'expected redis source');
  assert.strictEqual(res.body.members.length, 2);
  assert.strictEqual(res.body.members[0].nodeId, 'redis-node-1');
  assert.strictEqual(res.body.members[0].status, 'ALIVE', 'redis nodes always ALIVE');
  assert.strictEqual(res.body.members[1].nodeId, 'redis-node-2');
  assert.strictEqual(res.body.members[1].status, 'ALIVE');
  assert.strictEqual(res.body.ownedLocally, 10);
}

async function testNoneFallbackWhenBothUnavailable() {
  console.log('  source="none" fallback when both unavailable');
  const deps = {
    kernel: null,
    redisMesh: null,
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.source, 'none', 'expected none source');
  assert.strictEqual(res.body.members.length, 0, 'expected empty member list');
  assert.strictEqual(res.body.ownedLocally, 0);
  assert.strictEqual(res.body.orphanedTotal, 0);
}

async function testMetricsUnavailableGracefulDefault() {
  console.log('  Metrics unavailable → graceful zero defaults');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'node-x', status: 'ALIVE' }] }),
    clusterMetrics: null, // no metrics module
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ownedLocally, 0, 'expected zero default');
  assert.strictEqual(res.body.orphanedTotal, 0);
  assert.strictEqual(res.body.duplicateClaimTotal, 0);
  assert.strictEqual(res.body.lockHeldLocally, 0);
}

async function testCorsHeaders() {
  console.log('  CORS headers present');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'node-z', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.getHeader('Access-Control-Allow-Origin'), '*');
  assert.strictEqual(res.getHeader('Access-Control-Allow-Headers'), '*');
  assert.strictEqual(res.getHeader('Access-Control-Allow-Methods'), 'GET, OPTIONS');
  assert.strictEqual(res.getHeader('Cache-Control'), 'no-cache');
}

async function testStableJsonShape() {
  console.log('  Stable JSON shape per module doc');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'stable-node', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics({
      values: { owned: 99, orphaned: 5, duplicate: 2, locks: 3 },
    }),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  const keys = Object.keys(res.body).sort();
  assert.deepStrictEqual(
    keys,
    ['duplicateClaimTotal', 'lockHeldLocally', 'members', 'orphanedTotal', 'ownedLocally', 'source', 'ts'],
    'expected stable keys'
  );
  assert.ok(Array.isArray(res.body.members), 'members must be array');
  assert.ok(typeof res.body.ownedLocally === 'number');
  assert.ok(typeof res.body.orphanedTotal === 'number');
  assert.ok(typeof res.body.duplicateClaimTotal === 'number');
  assert.ok(typeof res.body.lockHeldLocally === 'number');
  assert.ok(['kernel', 'redis', 'none'].includes(res.body.source), 'source must be enum value');
  assert.ok(typeof res.body.ts === 'string', 'ts must be string');
}

async function testKernelMemberWithoutStatus() {
  console.log('  Kernel member without explicit status defaults to ALIVE');
  const deps = {
    kernel: mockKernel({
      members: [{ id: 'no-status-node' }],
    }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.members[0].status, 'ALIVE', 'expected ALIVE default');
}

async function testRedisNodeWithIdVariant() {
  console.log('  Redis nodes support both id and nodeId fields');
  const deps = {
    kernel: null,
    redisMesh: mockRedisMesh({
      nodes: [{ id: 'id-field' }, { nodeId: 'nodeId-field' }],
    }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.members.length, 2);
  assert.strictEqual(res.body.members[0].nodeId, 'id-field');
  assert.strictEqual(res.body.members[1].nodeId, 'nodeId-field');
}

async function testErrorResponseWhen500() {
  console.log('  500 error response when redis throws');
  const deps = {
    kernel: null,
    redisMesh: mockRedisMesh({ throwError: true }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 500);
  assert.ok(res.body.error, 'expected error message');
  assert.ok(res.body.error.includes('redis unavailable'));
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running /api/cluster/snapshot tests...');
  await testKernelSourcedMembers();
  await testRedisFallbackWhenKernelUnavailable();
  await testNoneFallbackWhenBothUnavailable();
  await testMetricsUnavailableGracefulDefault();
  await testCorsHeaders();
  await testStableJsonShape();
  await testKernelMemberWithoutStatus();
  await testRedisNodeWithIdVariant();
  await testErrorResponseWhen500();
  console.log('✅ All /api/cluster/snapshot tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
