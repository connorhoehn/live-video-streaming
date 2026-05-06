'use strict';
/**
 * Unit tests for src/api/cluster/snapshot.js (hub task #2087).
 */

const assert = require('assert');
const snapshotHandler = require('../../../src/api/cluster/snapshot');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq() {
  return { headers: {} };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _headers: {},
    status(code)        { this.statusCode = code; return this; },
    json(obj)           { this.body = obj; return this; },
    setHeader(k, v)     { this._headers[k] = v; },
  };
  return res;
}

function makeRedisMesh(nodes = []) {
  return { getActiveNodes: async () => nodes };
}

function makeKernel(members = []) {
  return {
    clusterManager: {
      getMembership: () => ({
        values: () => members[Symbol.iterator](),
      }),
    },
  };
}

function makeClusterMetrics(values = {}) {
  // values: { metricName: number }
  const json = Object.entries(values).map(([name, val]) => ({
    name,
    values: [{ value: val, labels: {} }],
  }));
  return { register: { getMetricsAsJSON: async () => json } };
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('snapshot.js — GET /api/cluster/snapshot');

  await test('source=none and empty members when no kernel or redisMesh', async () => {
    const h = snapshotHandler({});
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.source, 'none');
    assert.deepStrictEqual(res.body.members, []);
    assert.ok(typeof res.body.ts === 'string');
  });

  await test('source=redis and mapped members from redisMesh', async () => {
    const nodes = [{ nodeId: 'n1' }, { id: 'n2' }];
    const h = snapshotHandler({ redisMesh: makeRedisMesh(nodes) });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.source, 'redis');
    assert.strictEqual(res.body.members.length, 2);
    assert.ok(res.body.members.every((m) => m.status === 'ALIVE'));
    assert.deepStrictEqual(
      res.body.members.map((m) => m.nodeId).sort(),
      ['n1', 'n2'],
    );
  });

  await test('source=kernel and mapped members from kernel.clusterManager', async () => {
    const members = [
      { id: 'n1', status: 'ALIVE' },
      { id: 'n2', status: 'SUSPECT' },
    ];
    const h = snapshotHandler({ kernel: makeKernel(members) });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.source, 'kernel');
    assert.strictEqual(res.body.members.length, 2);
    const n2 = res.body.members.find((m) => m.nodeId === 'n2');
    assert.strictEqual(n2.status, 'SUSPECT');
  });

  await test('kernel members without id are filtered out', async () => {
    const members = [{ id: 'n1', status: 'ALIVE' }, { status: 'ALIVE' }];
    const h = snapshotHandler({ kernel: makeKernel(members) });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.members.length, 1);
    assert.strictEqual(res.body.members[0].nodeId, 'n1');
  });

  await test('kernel takes precedence over redisMesh', async () => {
    const h = snapshotHandler({
      kernel: makeKernel([{ id: 'k1', status: 'ALIVE' }]),
      redisMesh: makeRedisMesh([{ nodeId: 'r1' }]),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.source, 'kernel');
    assert.strictEqual(res.body.members[0].nodeId, 'k1');
  });

  await test('metric values read from clusterMetrics dep', async () => {
    const h = snapshotHandler({
      clusterMetrics: makeClusterMetrics({
        dcore_router_owned_locally: 3,
        dcore_router_orphaned_total: 1,
        dcore_router_duplicate_claim_total: 2,
        dcore_lock_held_locally: 4,
      }),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.ownedLocally, 3);
    assert.strictEqual(res.body.orphanedTotal, 1);
    assert.strictEqual(res.body.duplicateClaimTotal, 2);
    assert.strictEqual(res.body.lockHeldLocally, 4);
  });

  await test('metrics default to 0 when clusterMetrics absent', async () => {
    const h = snapshotHandler({});
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.ownedLocally, 0);
    assert.strictEqual(res.body.orphanedTotal, 0);
    assert.strictEqual(res.body.duplicateClaimTotal, 0);
    assert.strictEqual(res.body.lockHeldLocally, 0);
  });

  await test('CORS headers are set', async () => {
    const h = snapshotHandler({});
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res._headers['Access-Control-Allow-Origin'], '*');
  });

  await test('500 when redisMesh.getActiveNodes throws', async () => {
    const h = snapshotHandler({
      redisMesh: { getActiveNodes: async () => { throw new Error('redis crash'); } },
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body.error);
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
