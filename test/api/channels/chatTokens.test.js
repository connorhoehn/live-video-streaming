'use strict';
/**
 * Unit tests for src/api/channels/chatTokens.js (hub task #2077).
 * Stubs signChat + CHAT_CAPABILITIES via require.cache to avoid RSA key deps.
 */

const assert = require('assert');

// ADMIN_TOKEN is now required (no 'admin' fallback) — set it before importing
// the route module so its env reads see a configured value during tests.
process.env.ADMIN_TOKEN = 'admin';

// ── Stub participantTokens before loading chatTokens ──────────────────────────

const VALID_CAPS = new Set(['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER', 'VIEW_MESSAGES']);
let signChatShouldThrow = false;

require.cache[require.resolve('../../../src/auth/participantTokens')] = {
  id: require.resolve('../../../src/auth/participantTokens'),
  filename: require.resolve('../../../src/auth/participantTokens'),
  loaded: true,
  exports: {
    signChat: ({ arn, userId }) => {
      if (signChatShouldThrow) throw new Error('sign error');
      return `fake.jwt.${userId}@${arn}`;
    },
    CHAT_CAPABILITIES: VALID_CAPS,
  },
};

const { post } = require('../../../src/api/channels/chatTokens');

// ── Test doubles ──────────────────────────────────────────────────────────────

const ARN = 'arn:local:channel/ch-1';
const ENCODED_ARN = encodeURIComponent(ARN);
const AUTH_HEADER = 'Bearer admin'; // ADMIN_TOKEN defaults to 'admin'

function makeReq({ body = {}, authorization = AUTH_HEADER } = {}) {
  return {
    headers: { authorization },
    params: { arn: ENCODED_ARN },
    body,
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _type: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
    type(t)      { this._type = t; return this; },
    send(s)      { this.body = s; return this; },
  };
  return res;
}

function makeChannelStore(channel = { arn: ARN }) {
  return { get: async (arn) => (arn === ARN ? channel : null) };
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
  console.log('chatTokens.js — POST /api/channels/:arn/chat-tokens');

  await test('401 when Authorization header is absent', async () => {
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ authorization: '' }), res);
    assert.strictEqual(res.statusCode, 401);
  });

  await test('401 when Authorization token is wrong', async () => {
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ authorization: 'Bearer wrong-token' }), res);
    assert.strictEqual(res.statusCode, 401);
  });

  await test('404 when channel not found', async () => {
    const h = post({ channelStore: { get: async () => null } });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1' } }), res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('400 when userId is missing', async () => {
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: {} }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('400 when userId is not a string', async () => {
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 42 } }), res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('400 on unknown capability', async () => {
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1', capabilities: ['UNKNOWN_CAP'] } }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error.includes('UNKNOWN_CAP'));
  });

  await test('200 with correct token shape on success', async () => {
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1' } }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(typeof res.body.token === 'string');
    assert.ok(typeof res.body.sessionExpirationTime === 'string');
    assert.ok(typeof res.body.tokenExpirationTime === 'string');
  });

  await test('200 session duration defaults to 60 minutes (3600 s)', async () => {
    const before = Date.now();
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1' } }), res);
    const after = Date.now();
    const exp = new Date(res.body.sessionExpirationTime).getTime();
    const deltaSec = (exp - before) / 1000;
    assert.ok(deltaSec > 3590 && deltaSec <= 3600 + (after - before) / 1000);
  });

  await test('200 sessionDurationInMinutes is capped at 180 min', async () => {
    const before = Date.now();
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1', sessionDurationInMinutes: 999 } }), res);
    const exp = new Date(res.body.sessionExpirationTime).getTime();
    const deltaSec = (exp - before) / 1000;
    assert.ok(deltaSec <= 180 * 60 + 5, `expected ≤ 10805s, got ${deltaSec}`);
  });

  for (const bad of [0, -5, 1.5, '60', 'forever', true, {}]) {
    await test(`400 on sessionDurationInMinutes=${JSON.stringify(bad)}`, async () => {
      const h = post({ channelStore: makeChannelStore() });
      const res = makeRes();
      await h(makeReq({ body: { userId: 'u1', sessionDurationInMinutes: bad } }), res);
      assert.strictEqual(res.statusCode, 400, `got ${res.statusCode}`);
      assert.match(res.body.error, /sessionDurationInMinutes/);
    });
  }

  await test('200 sessionDurationInMinutes=1 gives a one-minute token', async () => {
    const before = Date.now();
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1', sessionDurationInMinutes: 1 } }), res);
    assert.strictEqual(res.statusCode, 200);
    const deltaSec = (new Date(res.body.sessionExpirationTime).getTime() - before) / 1000;
    assert.ok(deltaSec >= 55 && deltaSec <= 65, `expected ~60s, got ${deltaSec}`);
  });

  await test('LVS_CHAT_TOKEN_MAX_SESSION_MINUTES lowers the cap', async () => {
    const prev = process.env.LVS_CHAT_TOKEN_MAX_SESSION_MINUTES;
    process.env.LVS_CHAT_TOKEN_MAX_SESSION_MINUTES = '30';
    try {
      const before = Date.now();
      const h = post({ channelStore: makeChannelStore() });
      const res = makeRes();
      await h(makeReq({ body: { userId: 'u1', sessionDurationInMinutes: 120 } }), res);
      assert.strictEqual(res.statusCode, 200);
      const deltaSec = (new Date(res.body.sessionExpirationTime).getTime() - before) / 1000;
      assert.ok(deltaSec <= 30 * 60 + 5 && deltaSec > 30 * 60 - 5, `expected ~1800s, got ${deltaSec}`);
    } finally {
      if (prev === undefined) delete process.env.LVS_CHAT_TOKEN_MAX_SESSION_MINUTES;
      else process.env.LVS_CHAT_TOKEN_MAX_SESSION_MINUTES = prev;
    }
  });

  await test('400 when signChat throws', async () => {
    signChatShouldThrow = true;
    const h = post({ channelStore: makeChannelStore() });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1' } }), res);
    signChatShouldThrow = false;
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.error, 'sign error');
  });

  await test('500 on unexpected error (channelStore throws)', async () => {
    const h = post({ channelStore: { get: async () => { throw new Error('db crash'); } } });
    const res = makeRes();
    await h(makeReq({ body: { userId: 'u1' } }), res);
    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body.error);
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
