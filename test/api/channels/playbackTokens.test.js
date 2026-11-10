'use strict';
/**
 * Unit tests for POST /api/channels/:arn/playback-tokens (hub task #2054)
 * Tests the business-logic handler directly, bypassing the auth middleware.
 */

const crypto  = require('crypto');
const assert  = require('assert');
const jwt     = require('jsonwebtoken');

// ── Mock RSA keys (must be injected before requiring auth modules) ────────────

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding:  { type: 'spki',  format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const kid = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

const mockKeys = {
  activeKey:   { privateKey, publicKey, kid },
  allPublicKeys: [{ publicKey, kid }],
  load() { return this; },
};

require.cache[require.resolve('../../../src/auth/keys')] = { exports: mockKeys };

// Mock bearerAuth — return a pass-through middleware (auth is tested separately).
require.cache[require.resolve('../../../src/auth/bearerAuth')] = {
  exports: () => () => (_req, _res, next) => next(),
};

// Now load the handler (which transitively requires the mocked modules above).
const playbackTokensFactory = require('../../../src/api/channels/playbackTokens');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq({ body = {}, params = {} } = {}) {
  return { headers: {}, body, params };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)   { this.body = obj; return this; },
    send(b)     { this.body = b; return this; },
    type(t)     { this._type = t; return this; },
  };
  return res;
}

function mockChannelStore(channels = {}) {
  return { async get(arn) { return channels[arn] ?? null; } };
}

// Get the inner handler (index 1 of the returned middleware array).
function makeHandler(channels = {}) {
  const deps = { channelStore: mockChannelStore(channels) };
  const middlewares = playbackTokensFactory(deps);
  return middlewares[1]; // business logic, after auth middleware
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
    if (err.stack) console.error(err.stack);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

const ARN = 'arn:local:channel:test/ch-1';
const CHANNEL = { arn: ARN, name: 'test-channel' };

async function main() {
  console.log('playbackTokens.js');

  await test('404 when channel is not found', async () => {
    const handler = makeHandler({});
    const req = makeReq({ body: {}, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with token + expiresAt for a known channel', async () => {
    const handler = makeHandler({ [ARN]: CHANNEL });
    const req = makeReq({ body: { viewerSession: 'vs-1' }, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(typeof res.body.token === 'string', 'token must be a string');
    assert.ok(typeof res.body.expiresAt === 'string', 'expiresAt must be a string');
  });

  await test('generated token has correct channelArn claim', async () => {
    const handler = makeHandler({ [ARN]: CHANNEL });
    const req = makeReq({ body: {}, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    const decoded = jwt.decode(res.body.token);
    assert.strictEqual(decoded.channelArn, ARN);
  });

  await test('default TTL is 3600 seconds when not specified', async () => {
    const before = Math.floor(Date.now() / 1000);
    const handler = makeHandler({ [ARN]: CHANNEL });
    const req = makeReq({ body: {}, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    const decoded = jwt.decode(res.body.token);
    const diff = decoded.exp - before;
    assert.ok(diff >= 3599 && diff <= 3601, `expected TTL ~3600, got ${diff}`);
  });

  await test('TTL is capped at 86400 seconds (24 h)', async () => {
    const before = Math.floor(Date.now() / 1000);
    const handler = makeHandler({ [ARN]: CHANNEL });
    const req = makeReq({ body: { ttlSeconds: 999999 }, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    const decoded = jwt.decode(res.body.token);
    const diff = decoded.exp - before;
    assert.ok(diff <= 86401, `TTL should be capped at 86400, got ${diff}`);
  });

  await test('expiresAt is aligned with the TTL', async () => {
    const handler = makeHandler({ [ARN]: CHANNEL });
    const req = makeReq({ body: { ttlSeconds: 7200 }, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    const before = Date.now();
    await handler(req, res);
    const expiresMs = new Date(res.body.expiresAt).getTime();
    // expiresAt should be ~7200 s from now (±5s tolerance)
    assert.ok(
      Math.abs(expiresMs - before - 7200 * 1000) < 5000,
      `expiresAt not aligned with TTL: diff=${expiresMs - before - 7200 * 1000}ms`
    );
  });

  // ── ttlSeconds validation ──────────────────────────────────────────────────

  for (const bad of ['3600', 'abc', -60, 0, 1.5, true, {}]) {
    await test(`400 on ttlSeconds=${JSON.stringify(bad)}`, async () => {
      const handler = makeHandler({ [ARN]: CHANNEL });
      const req = makeReq({ body: { ttlSeconds: bad }, params: { arn: encodeURIComponent(ARN) } });
      const res = makeRes();
      await handler(req, res);
      assert.strictEqual(res.statusCode, 400, `got ${res.statusCode}`);
      assert.match(res.body.error, /ttlSeconds/);
    });
  }

  await test('LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS lowers the cap', async () => {
    const prev = process.env.LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS;
    process.env.LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS = '600';
    try {
      const before = Math.floor(Date.now() / 1000);
      const handler = makeHandler({ [ARN]: CHANNEL });
      const req = makeReq({ body: { ttlSeconds: 3600 }, params: { arn: encodeURIComponent(ARN) } });
      const res = makeRes();
      await handler(req, res);
      assert.strictEqual(res.statusCode, 200);
      const diff = jwt.decode(res.body.token).exp - before;
      assert.ok(diff >= 599 && diff <= 601, `expected TTL ~600, got ${diff}`);
    } finally {
      if (prev === undefined) delete process.env.LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS;
      else process.env.LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS = prev;
    }
  });

  await test('200 when viewerSession is not provided (auto-generates one)', async () => {
    const handler = makeHandler({ [ARN]: CHANNEL });
    const req = makeReq({ body: {}, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.token);
  });

  await test('viewerId and viewerSessionVersion are minted into the token and echoed', async () => {
    const handler = makeHandler({ [ARN]: { arn: ARN } });
    const req = makeReq({ body: { viewerId: 'user-7', viewerSessionVersion: 2 }, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.viewerId, 'user-7');
    assert.strictEqual(res.body.viewerSessionVersion, 2);
    const claims = jwt.decode(res.body.token);
    assert.strictEqual(claims.viewerId, 'user-7');
    assert.strictEqual(claims.viewerSessionVersion, 2);
  });

  for (const [body, pattern] of [
    [{ viewerId: '' }, /viewerId/],
    [{ viewerId: 'x'.repeat(129) }, /viewerId/],
    [{ viewerId: 7 }, /viewerId/],
    [{ viewerSessionVersion: -1 }, /viewerSessionVersion/],
    [{ viewerSessionVersion: '1' }, /viewerSessionVersion/],
  ]) {
    await test(`400 on ${JSON.stringify(body).slice(0, 60)}`, async () => {
      const handler = makeHandler({ [ARN]: { arn: ARN } });
      const res = makeRes();
      await handler(makeReq({ body, params: { arn: encodeURIComponent(ARN) } }), res);
      assert.strictEqual(res.statusCode, 400);
      assert.match(res.body.error, pattern);
    });
  }

  await test('500 when an unexpected error is thrown', async () => {
    const brokenStore = {
      async get() { throw new Error('db exploded'); },
    };
    const middlewares = playbackTokensFactory({ channelStore: brokenStore });
    const handler = middlewares[1];
    const req = makeReq({ body: {}, params: { arn: encodeURIComponent(ARN) } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── Result summary ──────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
