'use strict';
/**
 * Unit tests for src/api/endpoints.js (hub task #2104).
 */

const assert = require('assert');
const endpointsHandler = require('../../src/api/endpoints');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq({ headers = {}, protocol = 'http' } = {}) {
  return { headers: { host: 'localhost:3000', ...headers }, protocol };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
  };
  return res;
}

function makeRedisMesh(nodes = [], connected = true) {
  return { connected, getActiveNodes: async () => nodes };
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
  console.log('endpoints.js — GET /api/endpoints');

  await test('returns [selfEntry] when redisMesh is absent', async () => {
    const h = endpointsHandler({ nodeId: 'n1' });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.length, 1);
    assert.strictEqual(res.body[0].nodeId, 'n1');
    assert.strictEqual(res.body[0].self, true);
    assert.strictEqual(res.body[0].healthy, true);
  });

  await test('returns [selfEntry] when redisMesh is not connected', async () => {
    const h = endpointsHandler({ nodeId: 'n1', redisMesh: makeRedisMesh([], false) });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.length, 1);
    assert.strictEqual(res.body[0].self, true);
  });

  await test('returns [selfEntry] when redisMesh returns empty node list', async () => {
    const h = endpointsHandler({ nodeId: 'n1', redisMesh: makeRedisMesh([]) });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.length, 1);
    assert.strictEqual(res.body[0].self, true);
  });

  await test('maps active nodes with correct shape', async () => {
    const nodes = [{ id: 'n2', host: '10.0.0.2', port: 3000, participants: 5, rooms: 2 }];
    const h = endpointsHandler({ nodeId: 'n1', redisMesh: makeRedisMesh(nodes) });
    const res = makeRes();
    await h(makeReq(), res);
    const n2 = res.body.find((e) => e.nodeId === 'n2');
    assert.ok(n2, 'n2 should be in response');
    assert.strictEqual(n2.url, 'http://10.0.0.2:3000');
    assert.strictEqual(n2.connections, 7); // participants+rooms
    assert.strictEqual(n2.self, false);
    assert.strictEqual(n2.healthy, true);
  });

  await test('self node gets selfUrl instead of direct host:port', async () => {
    const nodes = [{ id: 'n1', host: '10.0.0.1', port: 3000 }];
    const h = endpointsHandler({ nodeId: 'n1', redisMesh: makeRedisMesh(nodes) });
    const res = makeRes();
    await h(makeReq({ headers: { host: 'my-sfu.example.com' } }), res);
    const self = res.body.find((e) => e.self);
    assert.ok(self);
    assert.strictEqual(self.url, 'http://my-sfu.example.com');
  });

  await test('self not in Redis is prepended to list', async () => {
    const nodes = [{ id: 'n2', host: '10.0.0.2', port: 3000 }];
    const h = endpointsHandler({ nodeId: 'n1', redisMesh: makeRedisMesh(nodes) });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.length, 2);
    assert.strictEqual(res.body[0].nodeId, 'n1'); // prepended
    assert.strictEqual(res.body[0].self, true);
  });

  await test('x-forwarded-proto is respected in selfUrl', async () => {
    const h = endpointsHandler({ nodeId: 'n1' });
    const res = makeRes();
    await h(makeReq({ headers: { 'x-forwarded-proto': 'https', host: 'sfu.prod.example.com' } }), res);
    assert.strictEqual(res.body[0].url, 'https://sfu.prod.example.com');
  });

  await test('500 on unexpected error', async () => {
    const h = endpointsHandler({
      nodeId: 'n1',
      redisMesh: { connected: true, getActiveNodes: async () => { throw new Error('redis crash'); } },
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
