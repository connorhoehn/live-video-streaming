'use strict';
/**
 * Unit tests for src/api/pipe-transports/{connect,create,produce}.js
 * (hub task #2099). Also verifies the missing-log-import bug is fixed —
 * success paths previously returned 500 due to ReferenceError on log.info.
 */

const assert = require('assert');
const connectHandler = require('../../../src/api/pipe-transports/connect');
const createHandler  = require('../../../src/api/pipe-transports/create');
const produceHandler = require('../../../src/api/pipe-transports/produce');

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

// ── pipe-transports/connect ───────────────────────────────────────────────────

async function main() {
  console.log('pipe-transports/connect.js');

  await test('404 when pipe transport not found', async () => {
    const tm = { getPipeTransport: () => null };
    const h = connectHandler(tm);
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { ip: '10.0.0.1', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 404);
    assert.ok(res.body.error.includes('pt-1'));
  });

  await test('200 on successful connect (log.info no longer throws)', async () => {
    const tm = {
      getPipeTransport: () => ({ id: 'pt-1' }),
      connectPipeTransport: async () => {},
    };
    const h = connectHandler(tm);
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { ip: '10.0.0.1', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
  });

  await test('500 when connectPipeTransport throws', async () => {
    const tm = {
      getPipeTransport: () => ({ id: 'pt-1' }),
      connectPipeTransport: async () => { throw new Error('connect fail'); },
    };
    const h = connectHandler(tm);
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { ip: '10.0.0.1', port: 9000 } }, res);
    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(res.body.error, 'connect fail');
  });

  // ── pipe-transports/create ────────────────────────────────────────────────────

  console.log('pipe-transports/create.js');

  await test('404 when router not found', async () => {
    const rm = { getRouter: () => null, getDefaultRouter: () => null };
    const h = createHandler({}, rm);
    const res = makeRes();
    await h({ body: {} }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with pipe transport info on success', async () => {
    const info = { id: 'pt-new', ip: '10.0.0.1', port: 5000, srtpParameters: null };
    const tm = { createPipeTransport: async () => info };
    const rm = { getRouter: () => null, getDefaultRouter: () => ({ id: 'r1' }) };
    const h = createHandler(tm, rm);
    const res = makeRes();
    await h({ body: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'pt-new');
    assert.strictEqual(res.body.ip, '10.0.0.1');
    assert.strictEqual(res.body.port, 5000);
  });

  await test('uses specific routerId when provided in body', async () => {
    let usedRouterId = null;
    const rm = {
      getRouter: (id) => { usedRouterId = id; return { id }; },
      getDefaultRouter: () => ({ id: 'default' }),
    };
    const tm = { createPipeTransport: async () => ({ id: 'pt-x', ip: '10.0.0.1', port: 6000 }) };
    const h = createHandler(tm, rm);
    const res = makeRes();
    await h({ body: { routerId: 'router-specific' } }, res);
    assert.strictEqual(usedRouterId, 'router-specific');
    assert.strictEqual(res.statusCode, 200);
  });

  // ── pipe-transports/produce ───────────────────────────────────────────────────

  console.log('pipe-transports/produce.js');

  await test('400 when producerId is missing', async () => {
    const h = produceHandler({});
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: {} }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error.includes('producerId'));
  });

  await test('404 when producer not found', async () => {
    const tm = { getProducerById: () => null };
    const h = produceHandler(tm);
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { producerId: 'prod-x' } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('404 when pipe transport not found', async () => {
    const tm = { getProducerById: () => ({ id: 'prod-1' }), getPipeTransport: () => null };
    const h = produceHandler(tm);
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { producerId: 'prod-1' } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with pipe producer id on success', async () => {
    const tm = {
      getProducerById: () => ({ id: 'prod-1' }),
      getPipeTransport: () => ({ id: 'pt-1' }),
      createPipeProducer: async () => ({ id: 'pipe-prod-1' }),
    };
    const h = produceHandler(tm);
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { producerId: 'prod-1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'pipe-prod-1');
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
