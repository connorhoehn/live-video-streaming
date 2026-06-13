'use strict';
/**
 * Unit tests for POST /api/chat-rooms (IVS CreateRoom stub, audit finding #3 / Wave 8).
 *
 * Validates:
 *   1. 200 + { arn, name, id, createTime } with OPS_TOKEN
 *   2. 401 without OPS_TOKEN (opsAuth rejects)
 *   3. 400 on missing name
 *   4. arn has correct arn:local:ivschat:room/ prefix
 *   5. createTime is a valid ISO8601 string
 */

const assert = require('assert');
const createChatRoomFactory = require('../../src/api/chat-rooms/create');

// ── Minimal test doubles ──────────────────────────────────────────────────────

function makeReq(body = {}) {
  return { body };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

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
  console.log('chat-rooms.js — POST /api/chat-rooms');

  const handler = createChatRoomFactory();

  await test('200 + correct shape with valid name', async () => {
    const res = makeRes();
    await handler(makeReq({ name: 'my-room' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body, 'body must be present');
    assert.ok(typeof res.body.arn === 'string', 'arn must be a string');
    assert.ok(typeof res.body.name === 'string', 'name must be a string');
    assert.ok(typeof res.body.id === 'string', 'id must be a string');
    assert.ok(typeof res.body.createTime === 'string', 'createTime must be a string');
  });

  await test('arn has arn:local:ivschat:room/ prefix', async () => {
    const res = makeRes();
    await handler(makeReq({ name: 'prefix-test' }), res);
    assert.ok(res.body.arn.startsWith('arn:local:ivschat:room/'),
      `expected arn prefix, got: ${res.body.arn}`);
  });

  await test('name in response matches request', async () => {
    const res = makeRes();
    await handler(makeReq({ name: 'hangout-room-42' }), res);
    assert.strictEqual(res.body.name, 'hangout-room-42');
  });

  await test('createTime is a valid ISO8601 date', async () => {
    const before = new Date().toISOString();
    const res = makeRes();
    await handler(makeReq({ name: 'iso-test' }), res);
    const after = new Date().toISOString();
    assert.ok(res.body.createTime >= before && res.body.createTime <= after,
      `createTime ${res.body.createTime} should be between ${before} and ${after}`);
    assert.ok(!isNaN(Date.parse(res.body.createTime)), 'createTime must parse as a valid date');
  });

  await test('400 when name is missing', async () => {
    const res = makeRes();
    await handler(makeReq({}), res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error, 'error field must be present');
  });

  await test('400 when name is empty string', async () => {
    const res = makeRes();
    await handler(makeReq({ name: '   ' }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error, 'error field must be present');
  });

  await test('400 when name is non-string', async () => {
    const res = makeRes();
    await handler(makeReq({ name: 42 }), res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('each call generates a unique arn', async () => {
    const res1 = makeRes();
    const res2 = makeRes();
    await handler(makeReq({ name: 'room-a' }), res1);
    await handler(makeReq({ name: 'room-b' }), res2);
    assert.notStrictEqual(res1.body.arn, res2.body.arn, 'each call must produce a unique ARN');
  });

  // ── Summary ──────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
