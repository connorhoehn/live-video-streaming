/**
 * Integration tests for POST /api/channels/:arn/participant-tokens (hub#506).
 *
 * Validates:
 *   1. Happy path: valid publisher role → 200 with token
 *   2. Happy path: valid subscriber role → 200 with token
 *   3. Default role=subscriber when omitted
 *   4. Default ttlSeconds=3600 when omitted
 *   5. 400 bad request when role is invalid
 *   6. 401 unauthorized when streamKey missing or incorrect
 *   7. 404 not found when channel ARN doesn't exist
 *   8. Response shape includes token, expiresAt, role, arn
 */

'use strict';

const assert = require('assert');
const participantTokensFactory = require('../src/api/channels/participantTokens');
const { verify } = require('../src/auth/participantTokens');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ headers = {}, body = {}, params = {} } = {}) {
  return { headers, body, params };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(code) { this.statusCode = code; return this; },
    send(b) { this.body = b; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

function mockChannelStore({ channels = {} } = {}) {
  return {
    async get(arn) {
      return channels[arn] || null;
    },
    async resolveByKey(key) {
      for (const ch of Object.values(channels)) {
        if (ch.streamKey === key) return ch;
      }
      return null;
    },
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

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

async function testPublisherRoleHappyPath() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: `Bearer ${streamKey}` },
    body: { role: 'publisher', ttlSeconds: 1800 },
    params: { arn },
  });
  const res = makeRes();

  // Call auth middleware then handler
  await new Promise((resolve) => {
    auth(req, res, resolve);
  });
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  assert.ok(res.body, 'response body should exist');

  // IVS envelope (G9) — both paths must work
  const pt = res.body.participantToken;
  assert.ok(pt, 'participantToken sub-object must be present');
  assert.ok(pt.token, 'participantToken.token must be present');
  assert.ok(pt.participantId, 'participantToken.participantId must be present');
  assert.ok(pt.expirationTime, 'participantToken.expirationTime must be present');
  assert.deepStrictEqual(pt.capabilities, ['PUBLISH', 'SUBSCRIBE']);

  // Back-compat top-level fields
  assert.ok(res.body.token, 'top-level token must be preserved for back-compat');
  assert.ok(res.body.expiresAt, 'top-level expiresAt must be preserved for back-compat');
  assert.strictEqual(res.body.role, 'publisher', 'response role should be publisher');
  assert.strictEqual(res.body.arn, arn, 'response arn should match');

  // Verify token claims using the envelope token
  const claims = verify(pt.token);
  assert.ok(claims, 'token should verify');
  assert.strictEqual(claims.arn, arn);
  assert.strictEqual(claims.role, 'publisher');
  const now = Math.floor(Date.now() / 1000);
  const expDiff = claims.exp - now;
  assert.ok(expDiff >= 1795 && expDiff <= 1805, `expected exp ~1800s from now; got ${expDiff}s`);
}

async function testSubscriberRoleHappyPath() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: `Bearer ${streamKey}` },
    body: { role: 'subscriber' },
    params: { arn },
  });
  const res = makeRes();

  await new Promise((resolve) => {
    auth(req, res, resolve);
  });
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  assert.strictEqual(res.body.role, 'subscriber', 'response role should be subscriber');
  const pt = res.body.participantToken;
  assert.ok(pt, 'participantToken sub-object must be present');
  assert.deepStrictEqual(pt.capabilities, ['SUBSCRIBE']);

  const claims = verify(pt.token);
  assert.strictEqual(claims.role, 'subscriber');
}

async function testDefaultRoleSubscriber() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: `Bearer ${streamKey}` },
    body: {}, // role omitted
    params: { arn },
  });
  const res = makeRes();

  await new Promise((resolve) => {
    auth(req, res, resolve);
  });
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  assert.strictEqual(res.body.role, 'subscriber', 'default role should be subscriber');

  const claims = verify(res.body.token);
  assert.strictEqual(claims.role, 'subscriber');
}

async function testDefaultTtlSeconds() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: `Bearer ${streamKey}` },
    body: { role: 'publisher' }, // ttlSeconds omitted
    params: { arn },
  });
  const res = makeRes();

  await new Promise((resolve) => {
    auth(req, res, resolve);
  });
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);

  const claims = verify(res.body.token);
  const now = Math.floor(Date.now() / 1000);
  const expDiff = claims.exp - now;
  assert.ok(expDiff >= 3595 && expDiff <= 3605, `expected exp ~3600s from now; got ${expDiff}s`);
}

async function testInvalidRole() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: `Bearer ${streamKey}` },
    body: { role: 'admin' }, // invalid role
    params: { arn },
  });
  const res = makeRes();

  await new Promise((resolve) => {
    auth(req, res, resolve);
  });
  await handler(req, res);

  assert.strictEqual(res.statusCode, 400, `expected 400; got ${res.statusCode}`);
  assert.ok(res.body.error.includes('invalid role'), 'error should mention invalid role');
}

async function testUnauthorizedWithoutStreamKey() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: {}, // no Authorization header
    body: { role: 'publisher' },
    params: { arn },
  });
  const res = makeRes();

  // Auth middleware will call res.status().send() which doesn't invoke next()
  // Just call auth and check the response after
  auth(req, res, () => {
    throw new Error('next() should not be called on auth failure');
  });

  // Give middleware a tick to execute
  await new Promise(resolve => setImmediate(resolve));

  assert.strictEqual(res.statusCode, 401, `expected 401; got ${res.statusCode}`);
}

async function testUnauthorizedWithWrongStreamKey() {
  const arn = 'arn:local:channel:test/my-channel';
  const streamKey = 'sk_test_12345';
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, name: 'test-channel', streamKey },
    },
  });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: 'Bearer wrong-key' },
    body: { role: 'publisher' },
    params: { arn },
  });
  const res = makeRes();

  auth(req, res, () => {
    throw new Error('next() should not be called on auth failure');
  });

  await new Promise(resolve => setImmediate(resolve));

  assert.strictEqual(res.statusCode, 403, `expected 403; got ${res.statusCode}`);
}

async function testChannelNotFound() {
  const channelStore = mockChannelStore({ channels: {} });
  const handlers = participantTokensFactory({ channelStore });
  const [auth, handler] = handlers;

  const req = makeReq({
    headers: { authorization: 'Bearer some-key' },
    body: { role: 'publisher' },
    params: { arn: 'arn:local:channel:test/nonexistent' },
  });
  const res = makeRes();

  auth(req, res, () => {
    throw new Error('next() should not be called when channel not found');
  });

  await new Promise(resolve => setImmediate(resolve));

  assert.strictEqual(res.statusCode, 403, `expected 403 (auth fails when channel not found); got ${res.statusCode}`);
}

async function main() {
  console.log('\n=== POST /api/channels/:arn/participant-tokens (hub#506) ===');
  const results = [];
  results.push(await runTest('200 OK with publisher role', testPublisherRoleHappyPath));
  results.push(await runTest('200 OK with subscriber role', testSubscriberRoleHappyPath));
  results.push(await runTest('default role=subscriber when omitted', testDefaultRoleSubscriber));
  results.push(await runTest('default ttlSeconds=3600 when omitted', testDefaultTtlSeconds));
  results.push(await runTest('400 bad request when role is invalid', testInvalidRole));
  results.push(await runTest('401 unauthorized when Authorization header missing', testUnauthorizedWithoutStreamKey));
  results.push(await runTest('403 forbidden when streamKey is wrong', testUnauthorizedWithWrongStreamKey));
  results.push(await runTest('403 forbidden when channel ARN does not exist', testChannelNotFound));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
