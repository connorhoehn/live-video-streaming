'use strict';
/**
 * Unit tests for src/api/mesh/{handshake,list,reset}.js (hub task #2094).
 */

const assert = require('assert');
const handshakeHandler = require('../../../src/api/mesh/handshake');
const listHandler       = require('../../../src/api/mesh/list');
const resetHandler      = require('../../../src/api/mesh/reset');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
  };
  return res;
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

// ── mesh/handshake ────────────────────────────────────────────────────────────

async function main() {
  console.log('mesh/handshake.js');

  await test('400 when sourceNodeId is missing', async () => {
    const h = handshakeHandler({ meshPipeManager: {} });
    const res = makeRes();
    await h({ body: { ip: '10.0.0.1', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('400 when ip is missing', async () => {
    const h = handshakeHandler({ meshPipeManager: {} });
    const res = makeRes();
    await h({ body: { sourceNodeId: 'n1', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('200 with result from meshPipeManager.handleHandshake', async () => {
    const result = { localIp: '10.0.0.1', localPort: 9001 };
    const meshPipeManager = { handleHandshake: async () => result };
    const h = handshakeHandler({ meshPipeManager });
    const res = makeRes();
    await h({ body: { sourceNodeId: 'n1', ip: '10.0.0.2', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, result);
  });

  await test('500 when handleHandshake throws', async () => {
    const meshPipeManager = { handleHandshake: async () => { throw new Error('pipe crash'); } };
    const h = handshakeHandler({ meshPipeManager });
    const res = makeRes();
    await h({ body: { sourceNodeId: 'n1', ip: '10.0.0.2', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body.error);
  });

  // ── mesh/list ─────────────────────────────────────────────────────────────────

  console.log('mesh/list.js');

  await test('returns {} when meshPipeManager is absent', async () => {
    const h = listHandler({ meshPipeManager: null });
    const res = makeRes();
    h({}, res);
    assert.deepStrictEqual(res.body, {});
  });

  await test('returns mapped pipedProducers', async () => {
    const piped = new Map([
      ['p1', { sourceNodeId: 'n1', kind: 'video', roomId: 'room-1' }],
      ['p2', { sourceNodeId: 'n2', kind: 'audio', roomId: 'room-1' }],
    ]);
    const h = listHandler({ meshPipeManager: { pipedProducers: piped } });
    const res = makeRes();
    h({}, res);
    assert.strictEqual(res.body.p1.kind, 'video');
    assert.strictEqual(res.body.p2.sourceNodeId, 'n2');
  });

  // ── mesh/reset ────────────────────────────────────────────────────────────────

  console.log('mesh/reset.js');

  await test('400 when sourceNodeId is missing', async () => {
    const h = resetHandler({ meshPipeManager: {} });
    const res = makeRes();
    h({ body: {} }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('200 and calls evictPipe when meshPipeManager is present', async () => {
    let evicted = null;
    const meshPipeManager = { evictPipe: (id, reason) => { evicted = { id, reason }; } };
    const h = resetHandler({ meshPipeManager });
    const res = makeRes();
    h({ body: { sourceNodeId: 'n1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(evicted.id, 'n1');
  });

  await test('200 when meshPipeManager is absent (no eviction needed)', async () => {
    const h = resetHandler({ meshPipeManager: null });
    const res = makeRes();
    h({ body: { sourceNodeId: 'n1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.ok, true);
  });

  await test('500 when evictPipe throws', async () => {
    const meshPipeManager = { evictPipe: () => { throw new Error('evict crash'); } };
    const h = resetHandler({ meshPipeManager });
    const res = makeRes();
    h({ body: { sourceNodeId: 'n1' } }, res);
    assert.strictEqual(res.statusCode, 500);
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
