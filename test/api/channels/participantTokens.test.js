'use strict';
/**
 * Unit tests for src/api/channels/participantTokens.js (hub task #2080).
 * Stubs sign + bearerAuth via require.cache; tests the business-logic handler
 * at array index 1, bypassing auth middleware.
 */

const assert = require('assert');

// ── Stub auth deps before loading the handler ─────────────────────────────────

let signShouldThrow = false;
require.cache[require.resolve('../../../src/auth/participantTokens')] = {
  id: require.resolve('../../../src/auth/participantTokens'),
  filename: require.resolve('../../../src/auth/participantTokens'),
  loaded: true,
  exports: {
    sign: ({ arn, role, ttlSeconds }) => {
      if (signShouldThrow) throw new Error('sign error');
      return `fake.jwt.${role}@${arn}:${ttlSeconds}`;
    },
  },
};

require.cache[require.resolve('../../../src/auth/bearerAuth')] = {
  id: require.resolve('../../../src/auth/bearerAuth'),
  filename: require.resolve('../../../src/auth/bearerAuth'),
  loaded: true,
  exports: () => () => (_req, _res, next) => next(),
};

const participantTokensFactory = require('../../../src/api/channels/participantTokens');

// ── Test doubles ──────────────────────────────────────────────────────────────

const ARN = 'arn:local:channel/ch-1';
const ENCODED_ARN = encodeURIComponent(ARN);

function makeReq(body = {}) {
  return { headers: {}, params: { arn: ENCODED_ARN }, body };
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

function makeChannelStore() {
  return { get: async (arn) => ({ arn }) };
}

function makeHandler() {
  const middlewares = participantTokensFactory({ channelStore: makeChannelStore() });
  return middlewares[1]; // skip bearerAuth at index 0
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
  console.log('participantTokens.js — POST /api/channels/:arn/participant-tokens');

  await test('400 on invalid role', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'host' }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('200 publisher: token + expiresAt + role + arn in response', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'publisher' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(typeof res.body.token === 'string');
    assert.ok(typeof res.body.expiresAt === 'string');
    assert.strictEqual(res.body.role, 'publisher');
    assert.strictEqual(res.body.arn, ARN);
  });

  await test('200 subscriber is the default when role is omitted', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({}), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.role, 'subscriber');
  });

  await test('default ttlSeconds is 3600 — expiresAt is ~1h from now', async () => {
    const before = Date.now();
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'subscriber' }), res);
    const after = Date.now();
    const exp = new Date(res.body.expiresAt).getTime();
    const deltaSec = (exp - before) / 1000;
    assert.ok(deltaSec > 3590 && deltaSec <= 3600 + (after - before) / 1000,
      `expected ~3600s, got ${deltaSec}`);
  });

  await test('custom ttlSeconds is reflected in expiresAt', async () => {
    const before = Date.now();
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'publisher', ttlSeconds: 7200 }), res);
    const exp = new Date(res.body.expiresAt).getTime();
    const deltaSec = (exp - before) / 1000;
    assert.ok(deltaSec > 7190 && deltaSec <= 7210, `expected ~7200s, got ${deltaSec}`);
  });

  await test('500 when sign throws', async () => {
    signShouldThrow = true;
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'publisher' }), res);
    signShouldThrow = false;
    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(res.body.error, 'sign error');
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
