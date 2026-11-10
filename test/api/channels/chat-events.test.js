/**
 * Unit tests for POST /api/channels/:arn/chat/events
 * (IVS SendEvent parity — Wave 7 Stream 4.2, consumer audit G6)
 *
 * Coverage:
 *   1. Success: 200 + event reaches a mock streamEventsHub subscriber
 *   2. Auth: 401 without any token
 *   3. Auth: 401 with wrong/invalid admin token
 *   4. Auth: 200 with the admin token
 *   4b-4h. Auth: SendEvent is server-side only — service token and the
 *      channel's stream key pass; participant tokens (either role), chat
 *      tokens and HS256 tokens get 403, another channel's key gets 403
 *   5. Not-found: 404 when channel doesn't exist
 *   6. Validation: 400 on empty eventName
 *   7. Validation: 400 on eventName exceeding 64 chars
 *   8. Validation: 400 on too many attributes (>10)
 *   9. Validation: 400 on attribute key too long (>256 chars)
 *  10. Validation: 400 on attribute value too long (>256 chars)
 *  11. Success with attributes: emitted payload includes attributes
 *  12. streamEventsHub missing: 503
 *  13. Response shape: eventId + publishedAt present and well-formed
 */

'use strict';

const assert = require('assert');

// Set ADMIN_TOKEN before requiring any module that reads process.env at load
// time (adminAuth.js reads it per-call so this is fine either way, but being
// explicit prevents surprises).
process.env.ADMIN_TOKEN = 'test-admin-secret';
process.env.LVS_SERVICE_TOKEN = 'test-service-secret';
// No PEMs mounted → participantTokens signs with an ephemeral keypair, so
// the tests below can mint real participant and chat tokens.
process.env.JWT_KEY_DIR = require('path').join(__dirname, '__no_such_key_dir__');

const { postChatEvent, _internals } = require('../../../src/api/channels/chat-events');
const { validateBody } = _internals;
const { sign, signChat } = require('../../../src/auth/participantTokens');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq({ arn = 'arn:test:channel/abc', headers = {}, body = {} } = {}) {
  return {
    params: { arn: encodeURIComponent(arn) },
    headers,
    body,
    log: {
      child() { return this; },
      info() {},
      warn() {},
      error() {},
    },
  };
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

function mockChannelStore({ channels = {} } = {}) {
  return {
    async get(arn) {
      return channels[arn] || null;
    },
    async resolveByKey(key) {
      return Object.values(channels).find((c) => c.streamKey && c.streamKey === key) || null;
    },
  };
}

function mockStreamEventsHub() {
  const emitted = [];
  return {
    emit(arn, type, data) {
      emitted.push({ arn, type, data });
    },
    _emitted: emitted,
  };
}

const TEST_ARN = 'arn:test:channel/abc';
const ADMIN_HDR = { authorization: 'Bearer test-admin-secret' };

// ── Tests ─────────────────────────────────────────────────────────────────────

async function testSuccessBasic() {
  console.log('  1. Success: 200 + event emitted to hub');

  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'lobby:open' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
  assert.strictEqual(hub._emitted.length, 1, 'expected exactly one hub.emit call');
  assert.strictEqual(hub._emitted[0].arn, TEST_ARN);
  assert.strictEqual(hub._emitted[0].type, 'chat:event');
  assert.strictEqual(hub._emitted[0].data.eventName, 'lobby:open');
}

async function testAuth401NoToken() {
  console.log('  2. Auth: 401 with no token');

  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: {},
    body: { eventName: 'lobby:open' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 401, `expected 401, got ${res.statusCode}`);
  assert.strictEqual(hub._emitted.length, 0, 'hub must not emit on auth failure');
}

async function testAuth401WrongToken() {
  console.log('  3. Auth: 401 with wrong admin token');

  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: { authorization: 'Bearer wrong-token' },
    body: { eventName: 'promo:start' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 401, `expected 401, got ${res.statusCode}`);
  assert.strictEqual(hub._emitted.length, 0);
}

async function testAuth200AdminToken() {
  console.log('  4. Auth: 200 with valid admin token');
  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: { authorization: 'Bearer test-admin-secret' },
    body: { eventName: 'moderation:kick' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(hub._emitted[0].data.eventName, 'moderation:kick');
}

async function testChannelNotFound() {
  console.log('  5. Not-found: 404 when channel does not exist');

  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: {} }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: 'arn:test:channel/missing',
    headers: ADMIN_HDR,
    body: { eventName: 'test' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 404, `expected 404, got ${res.statusCode}`);
  assert.ok(res.body.error, 'expected an error field in body');
  assert.strictEqual(hub._emitted.length, 0);
}

async function testValidation400EmptyEventName() {
  console.log('  6. Validation: 400 on empty eventName');

  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: mockStreamEventsHub(),
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: '' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.ok(res.body.error.includes('eventName'));
}

async function testValidation400EventNameTooLong() {
  console.log('  7. Validation: 400 on eventName > 64 chars');

  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: mockStreamEventsHub(),
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'x'.repeat(65) },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.ok(res.body.error.includes('64'));
}

async function testValidation400TooManyAttributes() {
  console.log('  8. Validation: 400 on more than 10 attributes');

  const tooMany = {};
  for (let i = 0; i < 11; i++) tooMany[`key${i}`] = 'value';

  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: mockStreamEventsHub(),
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'test', attributes: tooMany },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.ok(res.body.error.includes('10'));
}

async function testValidation400AttrKeyTooLong() {
  console.log('  9. Validation: 400 on attribute key > 256 chars');

  const badKey = 'k'.repeat(257);
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: mockStreamEventsHub(),
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'test', attributes: { [badKey]: 'value' } },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.ok(res.body.error.includes('256'));
}

async function testValidation400AttrValueTooLong() {
  console.log(' 10. Validation: 400 on attribute value > 256 chars');

  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: mockStreamEventsHub(),
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'test', attributes: { key: 'v'.repeat(257) } },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.ok(res.body.error.includes('256'));
}

async function testSuccessWithAttributes() {
  console.log(' 11. Success: attributes forwarded in emitted payload');

  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const attrs = { userId: 'user-123', reason: 'moderation' };
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'user:kicked', attributes: attrs },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  const emitted = hub._emitted[0];
  assert.deepStrictEqual(emitted.data.attributes, attrs);
}

async function testHubMissing503() {
  console.log(' 12. streamEventsHub missing: 503');

  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: null,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'test' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 503);
}

async function testResponseShape() {
  console.log(' 13. Response shape: eventId + publishedAt well-formed');

  const hub = mockStreamEventsHub();
  const deps = {
    channelStore: mockChannelStore({ channels: { [TEST_ARN]: { arn: TEST_ARN } } }),
    streamEventsHub: hub,
  };
  const handler = postChatEvent(deps);
  const req = makeReq({
    arn: TEST_ARN,
    headers: ADMIN_HDR,
    body: { eventName: 'promo:banner' },
  });
  const res = makeRes();

  const before = new Date();
  await handler(req, res);
  const after = new Date();

  assert.strictEqual(res.statusCode, 200);
  assert.ok(typeof res.body.eventId === 'string' && res.body.eventId.length > 0,
    'eventId must be a non-empty string');
  assert.ok(typeof res.body.publishedAt === 'string',
    'publishedAt must be a string');
  const ts = new Date(res.body.publishedAt);
  assert.ok(!isNaN(ts.getTime()), 'publishedAt must be a valid ISO8601 timestamp');
  assert.ok(ts >= before && ts <= after, 'publishedAt must be within test execution window');
}

// ── validateBody unit tests (pure, no I/O) ────────────────────────────────────

function testValidateBodyUnit() {
  console.log(' 14. validateBody unit: happy path');
  const r = validateBody({ eventName: 'foo', attributes: { k: 'v' } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.eventName, 'foo');
  assert.deepStrictEqual(r.attributes, { k: 'v' });

  console.log(' 15. validateBody unit: missing eventName');
  assert.strictEqual(validateBody({ eventName: null }).ok, false);

  console.log(' 16. validateBody unit: whitespace-only eventName');
  assert.strictEqual(validateBody({ eventName: '   ' }).ok, false);

  console.log(' 17. validateBody unit: array attributes rejected');
  assert.strictEqual(validateBody({ eventName: 'e', attributes: ['a'] }).ok, false);

  console.log(' 18. validateBody unit: no attributes is fine');
  const r2 = validateBody({ eventName: 'e' });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.attributes, undefined);
}

// ── Runner ───────────────────────────────────────────────────────────────────
async function testHs256TokenRefused() {
  console.log('  3b. Auth: HS256 channel token refused, with or without LVS_JWT_HS256_ALLOWED');
  const jwt = require('jsonwebtoken');
  const saved = { s: process.env.JWT_SECRET, f: process.env.LVS_JWT_HS256_ALLOWED };
  process.env.JWT_SECRET = 'hs256-test-secret';
  const token = jwt.sign({ arn: TEST_ARN }, 'hs256-test-secret', { algorithm: 'HS256' });
  try {
    delete process.env.LVS_JWT_HS256_ALLOWED;
    let r = await callWith(`Bearer ${token}`);
    assert.strictEqual(r.res.statusCode, 401);
    assert.strictEqual(r.hub._emitted.length, 0);
    process.env.LVS_JWT_HS256_ALLOWED = 'true';
    r = await callWith(`Bearer ${token}`);
    assert.strictEqual(r.res.statusCode, 401);
    assert.strictEqual(r.hub._emitted.length, 0);
  } finally {
    if (saved.s === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = saved.s;
    if (saved.f === undefined) delete process.env.LVS_JWT_HS256_ALLOWED; else process.env.LVS_JWT_HS256_ALLOWED = saved.f;
  }
}

const STREAM_KEY = 'sk_test_channel_abc';
const OTHER_ARN = 'arn:test:channel/other';
const OTHER_STREAM_KEY = 'sk_test_channel_other';

async function callWith(authorization) {
  const hub = mockStreamEventsHub();
  const handler = postChatEvent({
    channelStore: mockChannelStore({
      channels: {
        [TEST_ARN]: { arn: TEST_ARN, streamKey: STREAM_KEY },
        [OTHER_ARN]: { arn: OTHER_ARN, streamKey: OTHER_STREAM_KEY },
      },
    }),
    streamEventsHub: hub,
  });
  const res = makeRes();
  const headers = authorization ? { authorization } : {};
  await handler(makeReq({ arn: TEST_ARN, headers, body: { eventName: 'moderation:kick' } }), res);
  return { res, hub };
}

async function testServerCredentialsAccepted() {
  console.log('  4b. Auth: 200 with the service token');
  let r = await callWith('Bearer test-service-secret');
  assert.strictEqual(r.res.statusCode, 200, JSON.stringify(r.res.body));
  assert.strictEqual(r.hub._emitted.length, 1);

  console.log('  4c. Auth: 200 with the channel stream key');
  r = await callWith(`Bearer ${STREAM_KEY}`);
  assert.strictEqual(r.res.statusCode, 200, JSON.stringify(r.res.body));
  assert.strictEqual(r.hub._emitted.length, 1);
}

async function testClientTokensForbidden() {
  const cases = [
    ['4d. subscriber participant token', sign({ arn: TEST_ARN, role: 'subscriber', participantId: 'viewer-1' })],
    ['4e. publisher participant token', sign({ arn: TEST_ARN, role: 'publisher', participantId: 'host-1' })],
    ['4f. view-only chat token', signChat({ arn: TEST_ARN, userId: 'viewer-1' })],
    ['4g. chat token with every chat capability', signChat({
      arn: TEST_ARN, userId: 'mod-1', capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER'],
    })],
    ['4h. another channel\'s stream key', OTHER_STREAM_KEY],
  ];
  for (const [label, tok] of cases) {
    console.log(`  ${label}: 403, nothing emitted`);
    const r = await callWith(`Bearer ${tok}`);
    assert.strictEqual(r.res.statusCode, 403, `${label}: expected 403, got ${r.res.statusCode}`);
    assert.strictEqual(r.hub._emitted.length, 0, `${label}: hub must not emit`);
  }
}


async function run() {
  console.log('\nRunning POST /api/channels/:arn/chat/events tests...');

  await testSuccessBasic();
  await testAuth401NoToken();
  await testAuth401WrongToken();
  await testHs256TokenRefused();
  await testAuth200AdminToken();
  await testServerCredentialsAccepted();
  await testClientTokensForbidden();
  await testChannelNotFound();
  await testValidation400EmptyEventName();
  await testValidation400EventNameTooLong();
  await testValidation400TooManyAttributes();
  await testValidation400AttrKeyTooLong();
  await testValidation400AttrValueTooLong();
  await testSuccessWithAttributes();
  await testHubMissing503();
  await testResponseShape();
  testValidateBodyUnit(); // sync

  console.log('✅ All chat-events tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
