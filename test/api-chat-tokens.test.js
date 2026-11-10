/**
 * Unit tests for src/api/channels/chatTokens.js — chat JWT token minting.
 *
 * Tests cover:
 *   - POST /api/channels/:arn/chat-tokens: mints JWT with capabilities
 *   - Auth: rejects unauthorized requests (401)
 *   - Validation: missing userId (400), invalid capabilities (400), missing channel (404)
 *   - TTL bounds: sessionDurationInMinutes clamped to 180 min, 0 → 400, default 60
 *   - Error handling: signChat() failures (400), general errors (500)
 */

'use strict';

const assert = require('assert');

// Mock the auth module before requiring the handler
const mockSignChat = { fn: null };
const CHAT_CAPABILITIES = new Set(['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER']);

const Module = require('module');
const originalRequire = Module.prototype.require;
Module.prototype.require = function(id) {
  if (id === '../../auth/participantTokens') {
    return {
      signChat: (...args) => mockSignChat.fn(...args),
      CHAT_CAPABILITIES
    };
  }
  return originalRequire.apply(this, arguments);
};

const { post } = require('../src/api/channels/chatTokens');

// Restore original require
Module.prototype.require = originalRequire;

function makeReq({ params = {}, headers = {}, body = {} } = {}) {
  return { params, headers, body };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    _type: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    type(t) { this._type = t; return this; },
    send(b) { this.body = b; return this; }
  };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✔ ${name}`);
    return true;
  } catch (err) {
    console.error(`✘ ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

const ADMIN_TOKEN = 'test-admin-token';

// ──────────────────────────────────────────────────────────────────────
// POST /api/channels/:arn/chat-tokens tests
// ──────────────────────────────────────────────────────────────────────

async function testPostMintsTokenWithCapabilities() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'signed-jwt-token';
  };

  const channelStore = {
    get: async (arn) => ({ arn, name: 'test-channel' })
  };

  const req = makeReq({
    params: { arn: 'arn%3Achannel%3Atest' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: {
      userId: 'user-123',
      capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE'],
      attributes: { displayName: 'Test User' },
      sessionDurationInMinutes: 30
    }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.token, 'signed-jwt-token');
  assert.ok(res.body.sessionExpirationTime);
  assert.ok(res.body.tokenExpirationTime);

  assert.strictEqual(signChatCalls.length, 1);
  assert.strictEqual(signChatCalls[0].arn, 'arn:channel:test');
  assert.strictEqual(signChatCalls[0].userId, 'user-123');
  assert.deepStrictEqual(signChatCalls[0].capabilities, ['SEND_MESSAGE', 'DELETE_MESSAGE']);
  assert.deepStrictEqual(signChatCalls[0].attributes, { displayName: 'Test User' });
  assert.strictEqual(signChatCalls[0].ttlSeconds, 30 * 60);
}

async function testPostReturnsTokenExpirationTime() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;
  mockSignChat.fn = () => 'jwt';

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const now = Date.now();
  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1', sessionDurationInMinutes: 10 }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  const expirationTime = new Date(res.body.sessionExpirationTime).getTime();
  const expectedMin = now + 9.9 * 60 * 1000;
  const expectedMax = now + 10.1 * 60 * 1000;
  assert.ok(expirationTime >= expectedMin && expirationTime <= expectedMax,
    'expiration time should be ~10 minutes from now');
  assert.strictEqual(res.body.sessionExpirationTime, res.body.tokenExpirationTime);
}

async function testPostRejects401WhenUnauthorized() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: 'Bearer wrong-token' },
    body: { userId: 'user-1' }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body, 'unauthorized');
}

async function testPostRejects401WhenNoAuthHeader() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: {},
    body: { userId: 'user-1' }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 401);
}

async function testPostReturns400WhenUserIdMissing() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { capabilities: ['SEND_MESSAGE'] }
    // userId missing
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /userId required/);
}

async function testPostReturns400WhenUserIdNotString() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 12345 } // number, not string
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /userId required/);
}

async function testPostReturns400ForInvalidCapability() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: {
      userId: 'user-1',
      capabilities: ['SEND_MESSAGE', 'INVALID_CAP']
    }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /unknown capability: INVALID_CAP/);
}

async function testPostReturns404WhenChannelNotFound() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  const channelStore = {
    get: async () => null // channel not found
  };

  const req = makeReq({
    params: { arn: 'arn:missing' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1' }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(res.body, 'channel not found');
}

async function testPostDefaultsTo60MinutesTTL() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1' }
    // sessionDurationInMinutes not provided
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(signChatCalls[0].ttlSeconds, 60 * 60); // 60 minutes default
}

async function testPostRejectsZeroTTL() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1', sessionDurationInMinutes: 0 }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(signChatCalls.length, 0); // no token minted
}

async function testPostClampsTTLToMax180Minutes() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1', sessionDurationInMinutes: 300 }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(signChatCalls[0].ttlSeconds, 180 * 60); // clamped to 180 minutes
}

async function testPostPassesAttributesToSignChat() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: {
      userId: 'user-1',
      attributes: { role: 'moderator', color: 'blue' }
    }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(signChatCalls[0].attributes, { role: 'moderator', color: 'blue' });
}

async function testPostOmitsAttributesWhenNotProvided() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1' }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(signChatCalls[0].attributes, undefined);
}

async function testPostReturns400WhenSignChatThrows() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  mockSignChat.fn = () => {
    throw new Error('Private key not found');
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1' }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /Private key not found/);
}

async function testPostReturns500OnUnexpectedError() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;
  mockSignChat.fn = () => 'jwt';

  const channelStore = {
    get: async () => {
      throw new Error('Database connection lost');
    }
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: { userId: 'user-1' }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 500);
  assert.match(res.body.error, /Database connection lost/);
}

async function testPostHandlesEmptyCapabilitiesArray() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: {
      userId: 'user-1',
      capabilities: []
    }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(signChatCalls[0].capabilities, []);
}

async function testPostHandlesNonArrayCapabilities() {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  let signChatCalls = [];
  mockSignChat.fn = (opts) => {
    signChatCalls.push(opts);
    return 'jwt';
  };

  const channelStore = {
    get: async () => ({ arn: 'arn:test' })
  };

  const req = makeReq({
    params: { arn: 'arn:test' },
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    body: {
      userId: 'user-1',
      capabilities: 'SEND_MESSAGE' // not an array
    }
  });
  const res = makeRes();

  await post({ channelStore })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(signChatCalls[0].capabilities, []); // defaults to empty
}

// ──────────────────────────────────────────────────────────────────────
// Runner
// ──────────────────────────────────────────────────────────────────────

(async () => {
  const tests = [
    ['POST mints token with capabilities', testPostMintsTokenWithCapabilities],
    ['POST returns token expiration time', testPostReturnsTokenExpirationTime],
    ['POST rejects 401 when unauthorized', testPostRejects401WhenUnauthorized],
    ['POST rejects 401 when no auth header', testPostRejects401WhenNoAuthHeader],
    ['POST returns 400 when userId missing', testPostReturns400WhenUserIdMissing],
    ['POST returns 400 when userId not string', testPostReturns400WhenUserIdNotString],
    ['POST returns 400 for invalid capability', testPostReturns400ForInvalidCapability],
    ['POST returns 404 when channel not found', testPostReturns404WhenChannelNotFound],
    ['POST defaults to 60 minutes TTL', testPostDefaultsTo60MinutesTTL],
    ['POST rejects sessionDurationInMinutes=0 with 400', testPostRejectsZeroTTL],
    ['POST clamps TTL to max 180 minutes', testPostClampsTTLToMax180Minutes],
    ['POST passes attributes to signChat', testPostPassesAttributesToSignChat],
    ['POST omits attributes when not provided', testPostOmitsAttributesWhenNotProvided],
    ['POST returns 400 when signChat throws', testPostReturns400WhenSignChatThrows],
    ['POST returns 500 on unexpected error', testPostReturns500OnUnexpectedError],
    ['POST handles empty capabilities array', testPostHandlesEmptyCapabilitiesArray],
    ['POST handles non-array capabilities', testPostHandlesNonArrayCapabilities]
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed++;
  }

  console.log(`\n${passed}/${tests.length} tests passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
