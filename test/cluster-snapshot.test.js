/**
 * Unit tests for src/api/cluster/snapshot.js (hub#133 backend).
 *
 * Mocks express req/res + cluster-metrics. Verifies the handler:
 *   - reads from kernel when wired (real ALIVE/SUSPECT/DEAD)
 *   - falls back to Redis when kernel absent (every node ALIVE)
 *   - returns source="none" when neither is present
 *   - includes ownedLocally / orphanedTotal / duplicateClaimTotal /
 *     lockHeldLocally numerics from the prom registry
 *   - returns a stable ISO timestamp + open-CORS headers
 */

'use strict';

const assert = require('assert');

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

function makeMockClusterMetrics(values = {}) {
  return {
    register: {
      async getMetricsAsJSON() {
        return [
          { name: 'dcore_router_owned_locally', values: [{ value: values.owned ?? 0, labels: {} }] },
          { name: 'dcore_router_orphaned_total', values: [{ value: values.orphaned ?? 0, labels: {} }] },
          { name: 'dcore_router_duplicate_claim_total', values: [{ value: values.dup ?? 0, labels: {} }] },
          { name: 'dcore_lock_held_locally', values: [{ value: values.lock ?? 0, labels: {} }] },
        ];
      },
    },
  };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function testKernelSourcePath() {
  const handler = require('../src/api/cluster/snapshot');
  const deps = {
    clusterMetrics: makeMockClusterMetrics({ owned: 7, orphaned: 3, dup: 1, lock: 2 }),
    kernel: {
      clusterManager: {
        getMembership: () => new Map([
          ['A', { id: 'A', status: 'ALIVE' }],
          ['B', { id: 'B', status: 'SUSPECT' }],
          ['C', { id: 'C', status: 'DEAD' }],
        ]),
      },
    },
  };
  const res = makeRes();
  await handler(deps)({}, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.source, 'kernel');
  assert.strictEqual(res.body.members.length, 3);
  const byId = Object.fromEntries(res.body.members.map((m) => [m.nodeId, m.status]));
  assert.strictEqual(byId.A, 'ALIVE');
  assert.strictEqual(byId.B, 'SUSPECT');
  assert.strictEqual(byId.C, 'DEAD');
  assert.strictEqual(res.body.ownedLocally, 7);
  assert.strictEqual(res.body.orphanedTotal, 3);
  assert.strictEqual(res.body.duplicateClaimTotal, 1);
  assert.strictEqual(res.body.lockHeldLocally, 2);
  assert.ok(res.body.ts && new Date(res.body.ts).toString() !== 'Invalid Date');
  assert.strictEqual(res.headers['Access-Control-Allow-Origin'], '*');
}

async function testRedisFallback() {
  const handler = require('../src/api/cluster/snapshot');
  const deps = {
    clusterMetrics: makeMockClusterMetrics(),
    redisMesh: {
      async getActiveNodes() { return [{ id: 'sfu-0' }, { nodeId: 'sfu-1' }]; },
    },
  };
  const res = makeRes();
  await handler(deps)({}, res);

  assert.strictEqual(res.body.source, 'redis');
  assert.strictEqual(res.body.members.length, 2);
  for (const m of res.body.members) {
    assert.strictEqual(m.status, 'ALIVE',
      `redis-derived nodes must report ALIVE; got ${m.status} for ${m.nodeId}`);
  }
}

async function testNoBackendIsBenign() {
  const handler = require('../src/api/cluster/snapshot');
  const deps = { clusterMetrics: makeMockClusterMetrics() };
  const res = makeRes();
  await handler(deps)({}, res);
  assert.strictEqual(res.body.source, 'none');
  assert.strictEqual(res.body.members.length, 0);
  // Counters still appear (zero) so consumer code can rely on shape.
  assert.strictEqual(res.body.ownedLocally, 0);
  assert.strictEqual(res.body.orphanedTotal, 0);
}

async function testKernelPreferredOverRedis() {
  const handler = require('../src/api/cluster/snapshot');
  let redisCalled = false;
  const deps = {
    clusterMetrics: makeMockClusterMetrics(),
    kernel: {
      clusterManager: {
        getMembership: () => new Map([['K', { id: 'K', status: 'ALIVE' }]]),
      },
    },
    redisMesh: {
      async getActiveNodes() { redisCalled = true; return [{ id: 'R' }]; },
    },
  };
  const res = makeRes();
  await handler(deps)({}, res);
  assert.strictEqual(res.body.source, 'kernel');
  assert.strictEqual(redisCalled, false, 'redis must not be queried when kernel is wired');
}

async function testHandlerSurvivesMetricsFailure() {
  const handler = require('../src/api/cluster/snapshot');
  const deps = {
    clusterMetrics: { register: { async getMetricsAsJSON() { throw new Error('boom'); } } },
    redisMesh: { async getActiveNodes() { return [{ id: 'sfu-0' }]; } },
  };
  const res = makeRes();
  await handler(deps)({}, res);
  // Graceful degrade: members still surface, counters default to 0.
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.members.length, 1);
  assert.strictEqual(res.body.ownedLocally, 0);
}

async function main() {
  console.log('\n=== /api/cluster/snapshot (hub#133) ===');
  const results = [];
  results.push(await runTest('kernel source path', testKernelSourcePath));
  results.push(await runTest('redis fallback path', testRedisFallback));
  results.push(await runTest('no backend → source=none, zeros', testNoBackendIsBenign));
  results.push(await runTest('kernel preferred over redis', testKernelPreferredOverRedis));
  results.push(await runTest('handler survives metric-read failure', testHandlerSurvivesMetricsFailure));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
