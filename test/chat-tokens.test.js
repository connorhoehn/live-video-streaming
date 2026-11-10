/**
 * Integration tests for POST /api/channels/:arn/chat-tokens (hub#502).
 *
 * Validates:
 *   1. Happy path: valid userId + capabilities → 200 with token
 *   2. Auth: 401 unauthorized when Authorization header missing/incorrect
 *   3. 404 not found when channel ARN doesn't exist
 *   4. 400 bad request when userId missing
 *   5. 400 bad request when capabilities includes unknown capability
 *   6. sessionDurationInMinutes clamped to 180; 0 is rejected (400)
 *   7. Default sessionDurationInMinutes=60 when omitted
 *   8. Response shape matches IVS Chat CreateChatTokenCommand
 */

'use strict';

const assert = require('assert');

// ADMIN_TOKEN is now required (no 'admin' fallback) — set it before importing
// the route module so its env reads see a configured value during tests.
process.env.ADMIN_TOKEN = 'admin';

const { post } = require('../src/api/channels/chatTokens');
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

async function testHappyPath() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: {
      userId: 'user-123',
      capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE'],
      attributes: { role: 'moderator' },
      sessionDurationInMinutes: 30,
    },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  assert.ok(res.body, 'response body should exist');
  assert.ok(res.body.token, 'response should include token');
  assert.ok(res.body.sessionExpirationTime, 'response should include sessionExpirationTime');
  assert.ok(res.body.tokenExpirationTime, 'response should include tokenExpirationTime');

  // Verify token claims
  const claims = verify(res.body.token);
  assert.ok(claims, 'token should verify');
  assert.strictEqual(claims.arn, arn);
  assert.strictEqual(claims.sub, 'user-123'); // userId is encoded as 'sub' claim
  assert.ok(claims.capabilities.includes('SEND_MESSAGE'), 'capabilities should include SEND_MESSAGE');
  assert.ok(claims.capabilities.includes('DELETE_MESSAGE'), 'capabilities should include DELETE_MESSAGE');
  assert.ok(claims.capabilities.includes('VIEW_MESSAGES'), 'capabilities should auto-include VIEW_MESSAGES');
  assert.deepStrictEqual(claims.attributes, { role: 'moderator' });
}

async function testUnauthorizedWithoutBearerToken() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: {},
    body: { userId: 'user-123' },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 401, `expected 401; got ${res.statusCode}`);
  assert.strictEqual(res.body, 'unauthorized');
}

async function testUnauthorizedWithWrongToken() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer wrong-token' },
    body: { userId: 'user-123' },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 401, `expected 401; got ${res.statusCode}`);
}

async function testChannelNotFound() {
  const channelStore = mockChannelStore({ channels: {} });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: { userId: 'user-123' },
    params: { arn: 'arn:local:channel:test/nonexistent' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 404, `expected 404; got ${res.statusCode}`);
  assert.strictEqual(res.body, 'channel not found');
}

async function testMissingUserId() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: {},
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400, `expected 400; got ${res.statusCode}`);
  assert.ok(res.body.error.includes('userId'), 'error should mention userId');
}

async function testUserIdLengthLimit() {
  const { MAX_IDENTIFIER_LENGTH, validateDisconnectInput, readChatLimits } = require('../src/chat/chatLimits');
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const mint = async (userId) => {
    const res = makeRes();
    await handler(makeReq({ headers: { authorization: 'Bearer admin' }, body: { userId }, params: { arn } }), res);
    return res;
  };

  // The longest id the DISCONNECT_USER action accepts can be minted...
  const longest = 'u'.repeat(MAX_IDENTIFIER_LENGTH);
  validateDisconnectInput({ userId: longest }, readChatLimits({}));
  const ok = await mint(longest);
  assert.strictEqual(ok.statusCode, 200, `expected 200 at the limit; got ${ok.statusCode}`);
  assert.strictEqual(verify(ok.body.token, { tokenType: 'chat' }).sub, longest);

  // ...and one more character is refused at mint, as the action would refuse it.
  const over = 'u'.repeat(MAX_IDENTIFIER_LENGTH + 1);
  assert.throws(() => validateDisconnectInput({ userId: over }, readChatLimits({})));
  const refused = await mint(over);
  assert.strictEqual(refused.statusCode, 400, `expected 400 over the limit; got ${refused.statusCode}`);
  assert.ok(refused.body.error.includes(String(MAX_IDENTIFIER_LENGTH)), 'error should state the limit');
}

async function testInvalidCapability() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: {
      userId: 'user-123',
      capabilities: ['SEND_MESSAGE', 'INVALID_CAPABILITY'],
    },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400, `expected 400; got ${res.statusCode}`);
  assert.ok(res.body.error.includes('unknown capability'), 'error should mention unknown capability');
}

async function testSessionDurationZeroRejected() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: {
      userId: 'user-123',
      sessionDurationInMinutes: 0,
    },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400, `expected 400; got ${res.statusCode}`);
  assert.ok(/sessionDurationInMinutes/.test(res.body.error), 'error should name the field');
}

async function testSessionDurationClampingMax() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: {
      userId: 'user-123',
      sessionDurationInMinutes: 300,
    },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  const claims = verify(res.body.token);
  // Token TTL should be clamped to 180 minutes = 10800 seconds
  const now = Math.floor(Date.now() / 1000);
  const expDiff = claims.exp - now;
  assert.ok(expDiff >= 10795 && expDiff <= 10805, `expected exp ~10800s from now; got ${expDiff}s`);
}

async function testDefaultSessionDuration() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: {
      userId: 'user-123',
      // sessionDurationInMinutes omitted
    },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  const claims = verify(res.body.token);
  // Default TTL should be 60 minutes = 3600 seconds
  const now = Math.floor(Date.now() / 1000);
  const expDiff = claims.exp - now;
  assert.ok(expDiff >= 3595 && expDiff <= 3605, `expected exp ~3600s from now; got ${expDiff}s`);
}

async function testResponseShapeMatchesIVS() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({
    channels: { [arn]: { arn, name: 'test-channel' } },
  });
  const handler = post({ channelStore });
  const req = makeReq({
    headers: { authorization: 'Bearer admin' },
    body: { userId: 'user-123' },
    params: { arn },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200; got ${res.statusCode}`);
  assert.ok(typeof res.body.token === 'string', 'token should be string');
  assert.ok(typeof res.body.sessionExpirationTime === 'string', 'sessionExpirationTime should be string');
  assert.ok(typeof res.body.tokenExpirationTime === 'string', 'tokenExpirationTime should be string');
  // Verify ISO date format
  assert.ok(!isNaN(Date.parse(res.body.sessionExpirationTime)), 'sessionExpirationTime should be ISO date');
  assert.ok(!isNaN(Date.parse(res.body.tokenExpirationTime)), 'tokenExpirationTime should be ISO date');
}

async function main() {
  console.log('\n=== POST /api/channels/:arn/chat-tokens (hub#502) ===');
  const results = [];
  results.push(await runTest('200 OK with valid userId + capabilities + attributes', testHappyPath));
  results.push(await runTest('401 unauthorized when Authorization header missing', testUnauthorizedWithoutBearerToken));
  results.push(await runTest('401 unauthorized when Authorization header has wrong token', testUnauthorizedWithWrongToken));
  results.push(await runTest('404 not found when channel ARN does not exist', testChannelNotFound));
  results.push(await runTest('400 bad request when userId missing', testMissingUserId));
  results.push(await runTest('userId: the DISCONNECT_USER limit (128) is enforced at mint with 400', testUserIdLengthLimit));
  results.push(await runTest('400 bad request when capabilities includes unknown capability', testInvalidCapability));
  results.push(await runTest('sessionDurationInMinutes=0 rejected with 400', testSessionDurationZeroRejected));
  results.push(await runTest('sessionDurationInMinutes clamped to max=180', testSessionDurationClampingMax));
  results.push(await runTest('default sessionDurationInMinutes=60 when omitted', testDefaultSessionDuration));
  results.push(await runTest('response shape matches IVS Chat CreateChatTokenCommand', testResponseShapeMatchesIVS));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
