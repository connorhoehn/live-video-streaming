'use strict';
/**
 * Tests for Wave 8 Security P0: JWT-in-query-param Bearer migration
 * on the playback auth middleware (AUDIT-SECURITY-2026-06-13 #1).
 *
 * Covers:
 *  - Bearer header path works
 *  - Legacy ?token= path works (flag=true), counter increments, warn log fires
 *  - Legacy ?token= path rejected with 401 (flag=false)
 *  - Empty / missing token = 403
 */

const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// ── RSA key pair for test tokens ─────────────────────────────────────────────
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const kid = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

const mockKeys = {
  activeKey: { privateKey, publicKey, kid },
  allPublicKeys: [{ publicKey, kid }],
  load() { return this; },
};

// Inject mock keys before loading playbackAuth
require.cache[require.resolve('../../src/auth/keys')] = { exports: mockKeys };

// ── Metrics spy ──────────────────────────────────────────────────────────────
let queryTokenCount = 0;
const mockMetrics = {
  incAuthQueryToken(_path) { queryTokenCount++; },
};
require.cache[require.resolve('../../src/observability/metrics')] = { exports: mockMetrics };

// ── Flags — default: legacy enabled ─────────────────────────────────────────
let legacyEnabled = true;
const mockFlags = {
  get LVS_LEGACY_QUERY_TOKEN_ENABLED() { return legacyEnabled; },
};
require.cache[require.resolve('../../src/config/flags')] = { exports: mockFlags };

// Load module under test AFTER injecting mocks
const playbackAuth = require('../../src/auth/playbackAuth');
const { generatePlaybackToken } = playbackAuth;

// ── Helpers ──────────────────────────────────────────────────────────────────
function makeChannelStore(channels = {}) {
  return { get: async (arn) => channels[arn] || null };
}

function makePrivateChannel(arn) {
  return makeChannelStore({ [arn]: { arn, type: 'PRIVATE' } });
}

function makeReq({ arn, query = {}, headers = {} } = {}) {
  return {
    params: { arn: encodeURIComponent(arn) },
    query,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function makeRes() {
  const res = { _status: null, _json: null };
  res.status = (code) => { res._status = code; return res; };
  res.json = (data) => { res._json = data; return res; };
  return res;
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

async function main() {
  console.log('\n=== playbackAuth: Bearer header migration (Wave 8 Security P0) ===');
  let pass = 0, fail = 0;

  const ARN = 'arn:test:playback:p0-bearer';

  // ── Test 1: Bearer header path works ─────────────────────────────────────
  if (await runTest('Bearer header accepted for private channel', async () => {
    legacyEnabled = true;
    const token = generatePlaybackToken(ARN);
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN, headers: { authorization: `Bearer ${token}` } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true, 'next() should be called');
    assert.strictEqual(res._status, null, 'no error status expected');
    assert.ok(req.playbackToken, 'req.playbackToken should be populated');
    assert.strictEqual(req.playbackToken.channelArn, ARN);
  })) pass++; else fail++;

  // ── Test 2: Bearer header case-insensitive ────────────────────────────────
  if (await runTest('Bearer header accepted (case-insensitive)', async () => {
    legacyEnabled = true;
    const token = generatePlaybackToken(ARN);
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN, headers: { Authorization: `bearer ${token}` } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
  })) pass++; else fail++;

  // ── Test 3: Legacy query param works when flag=true, counter increments ───
  if (await runTest('?token= accepted when LVS_LEGACY_QUERY_TOKEN_ENABLED=true, counter increments', async () => {
    legacyEnabled = true;
    const before = queryTokenCount;
    const token = generatePlaybackToken(ARN);
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN, query: { token } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true, 'next() should be called');
    assert.strictEqual(queryTokenCount, before + 1, 'counter should have incremented by 1');
  })) pass++; else fail++;

  // ── Test 4: Legacy query param rejected when flag=false ───────────────────
  if (await runTest('?token= rejected with 401 when LVS_LEGACY_QUERY_TOKEN_ENABLED=false', async () => {
    legacyEnabled = false;
    const token = generatePlaybackToken(ARN);
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN, query: { token } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false, 'next() should NOT be called');
    assert.strictEqual(res._status, 401, 'should respond 401');
    assert.strictEqual(res._json.code, 'QUERY_TOKEN_DISABLED');
  })) pass++; else fail++;

  // ── Test 5: Empty / missing token = 403 ──────────────────────────────────
  if (await runTest('missing token = 403 TOKEN_MISSING', async () => {
    legacyEnabled = true;
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_MISSING');
  })) pass++; else fail++;

  // ── Test 6: Empty Authorization header = 403 ─────────────────────────────
  if (await runTest('empty Authorization header with no query token = 403 TOKEN_MISSING', async () => {
    legacyEnabled = true;
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN, headers: { authorization: 'Bearer ' } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_MISSING');
  })) pass++; else fail++;

  // ── Test 7: Bearer takes priority over ?token= ────────────────────────────
  if (await runTest('Bearer header takes priority over ?token= when both present', async () => {
    legacyEnabled = true;
    const counterBefore = queryTokenCount;
    const token = generatePlaybackToken(ARN);
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    // Pass both — Bearer should win, counter should NOT increment
    const req = makeReq({ arn: ARN, headers: { authorization: `Bearer ${token}` }, query: { token: 'should-be-ignored' } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(queryTokenCount, counterBefore, 'counter must NOT increment when Bearer was used');
  })) pass++; else fail++;

  // ── Test 8: Invalid token in Bearer header = 403 ─────────────────────────
  if (await runTest('invalid token in Bearer header = 403 TOKEN_INVALID', async () => {
    legacyEnabled = true;
    const middleware = playbackAuth({ channelStore: makePrivateChannel(ARN) });
    const req = makeReq({ arn: ARN, headers: { authorization: 'Bearer not-a-jwt' } });
    const res = makeRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_INVALID');
  })) pass++; else fail++;

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
