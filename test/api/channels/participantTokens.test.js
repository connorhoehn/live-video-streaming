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

  await test('200 publisher: IVS participantToken envelope present', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'publisher' }), res);
    assert.strictEqual(res.statusCode, 200);
    // IVS envelope (G9 audit fix) — VNL reads .participantToken.*
    const pt = res.body.participantToken;
    assert.ok(pt, 'participantToken sub-object must be present');
    assert.ok(typeof pt.token === 'string', 'participantToken.token must be a string');
    assert.ok(typeof pt.participantId === 'string', 'participantToken.participantId must be a string');
    assert.ok(typeof pt.expirationTime === 'string', 'participantToken.expirationTime must be present');
    assert.deepStrictEqual(pt.capabilities, ['PUBLISH', 'SUBSCRIBE']);
    assert.ok(typeof pt.duration === 'number', 'participantToken.duration (minutes) must be a number');
    // Back-compat top-level fields must still exist
    assert.ok(typeof res.body.token === 'string', 'top-level token must be preserved for back-compat');
    assert.ok(typeof res.body.expiresAt === 'string', 'top-level expiresAt must be preserved for back-compat');
    assert.strictEqual(res.body.role, 'publisher');
    assert.strictEqual(res.body.arn, ARN);
  });

  await test('200 subscriber: capabilities = [SUBSCRIBE] only', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'subscriber' }), res);
    assert.strictEqual(res.statusCode, 200);
    const pt = res.body.participantToken;
    assert.ok(pt, 'participantToken sub-object must be present');
    assert.deepStrictEqual(pt.capabilities, ['SUBSCRIBE']);
  });

  await test('200 subscriber is the default when role is omitted', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({}), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.role, 'subscriber');
    assert.ok(res.body.participantToken, 'participantToken must be present even for default role');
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

  // ── ttlSeconds bounds ───────────────────────────────────────────────────────

  const FOURTEEN_DAYS = 14 * 24 * 60 * 60;
  // The stubbed sign() embeds the ttl it was given: fake.jwt.<role>@<arn>:<ttl>
  const signedTtl = (res) => Number(res.body.token.split(':').pop());

  await test('ttlSeconds above 14 days is clamped to 14 days (token and expiresAt)', async () => {
    const before = Date.now();
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'publisher', ttlSeconds: 5 * 365 * 24 * 60 * 60 }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(signedTtl(res), FOURTEEN_DAYS);
    const deltaSec = (new Date(res.body.expiresAt).getTime() - before) / 1000;
    assert.ok(deltaSec <= FOURTEEN_DAYS + 5, `expiresAt not clamped: ${deltaSec}s`);
    assert.strictEqual(res.body.participantToken.duration, FOURTEEN_DAYS / 60);
  });

  await test('LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS lowers the clamp', async () => {
    const prev = process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS;
    process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS = '7200';
    try {
      const h = makeHandler();
      const res = makeRes();
      await h(makeReq({ role: 'publisher', ttlSeconds: 86400 }), res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(signedTtl(res), 7200);
    } finally {
      if (prev === undefined) delete process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS;
      else process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS = prev;
    }
  });

  await test('LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS=unlimited does not lift the cap', async () => {
    const prev = process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS;
    process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS = 'unlimited';
    try {
      const h = makeHandler();
      const res = makeRes();
      await h(makeReq({ role: 'publisher', ttlSeconds: FOURTEEN_DAYS * 10 }), res);
      assert.strictEqual(signedTtl(res), FOURTEEN_DAYS);
    } finally {
      if (prev === undefined) delete process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS;
      else process.env.LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS = prev;
    }
  });

  for (const bad of ['3600', '10y', -60, 0, 1.5, true, {}, [3600]]) {
    await test(`400 on ttlSeconds=${JSON.stringify(bad)}`, async () => {
      const h = makeHandler();
      const res = makeRes();
      await h(makeReq({ role: 'publisher', ttlSeconds: bad }), res);
      assert.strictEqual(res.statusCode, 400, `got ${res.statusCode}`);
      assert.match(res.body.error, /ttlSeconds/);
    });
  }

  await test('ttlSeconds=null falls back to the 3600s default', async () => {
    const h = makeHandler();
    const res = makeRes();
    await h(makeReq({ role: 'subscriber', ttlSeconds: null }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(signedTtl(res), 3600);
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
