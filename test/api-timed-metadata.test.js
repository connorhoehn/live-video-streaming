/**
 * Integration tests for POST /api/channels/:arn/timed-metadata.
 *
 * Validates:
 *   1. POST with valid payload (202 response)
 *   2. Admin Bearer token auth (401 when missing)
 *   3. Channel not found (404)
 *   4. timedMetadataQueue unavailable (503)
 *   5. Invalid payload (400 error from queue.enqueue)
 *   6. Response shape (ok, id, startMs, channelArn)
 *   7. when parameter variants (now, ISO8601, epochMs)
 */

const assert = require('assert');

// ADMIN_TOKEN is now required (no 'admin' fallback) — set it before importing
// the route module so its env reads see a configured value during tests.
process.env.ADMIN_TOKEN = 'admin';

const { post: rawPost } = require('../src/api/channels/timedMetadata');

// These tests exercise auth, validation and the response shape; the channel
// is live on this pod (its HLS muxer runs here) unless a test says otherwise.
const LIVE_MUXER = { isRunning: () => true };
const post = (deps) => rawPost({ hlsMuxer: LIVE_MUXER, ...deps });

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ arn = 'test-arn', headers = {}, body = {} } = {}) {
  return {
    params: { arn: encodeURIComponent(arn) },
    headers,
    body,
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    contentType: null,
    status(code) { this.statusCode = code; return this; },
    type(t) { this.contentType = t; return this; },
    json(obj) { this.body = obj; return this; },
    send(str) { this.body = str; return this; },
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

function mockTimedMetadataQueue({ throwOnEnqueue = false, returnEntry = null } = {}) {
  const enqueued = [];
  return {
    enqueue(arn, payload) {
      if (throwOnEnqueue) throw new Error('invalid payload shape');
      const entry = returnEntry || {
        id: 'test-id-123',
        startMs: Date.now(),
        arn,
        payload,
      };
      enqueued.push({ arn, payload, entry });
      return entry;
    },
    _enqueued: enqueued,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testPostWithValidPayload() {
  console.log('  POST with valid payload returns 202');

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'test-arn': { arn: 'test-arn' } },
    }),
    timedMetadataQueue: mockTimedMetadataQueue({
      returnEntry: { id: 'abc-123', startMs: 1234567890, arn: 'test-arn' },
    }),
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'test-arn',
    headers: { authorization: 'Bearer admin' },
    body: { payload: 'ad-overlay-data', when: 'now' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 202, 'expected 202 Accepted');
  assert.strictEqual(res.body.ok, true);
  assert.strictEqual(res.body.id, 'abc-123');
  assert.strictEqual(res.body.startMs, 1234567890);
  assert.strictEqual(res.body.channelArn, 'test-arn');
}

async function testAuthRequired() {
  console.log('  401 when admin token missing');

  const deps = {
    channelStore: mockChannelStore(),
    timedMetadataQueue: mockTimedMetadataQueue(),
  };

  const handler = post(deps);
  const req = makeReq({ headers: {} });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.contentType, 'text/plain');
  assert.ok(res.body.includes('unauthorized'));
}

async function testAuthWithInvalidToken() {
  console.log('  401 when token invalid');

  const deps = {
    channelStore: mockChannelStore(),
    timedMetadataQueue: mockTimedMetadataQueue(),
  };

  const handler = post(deps);
  const req = makeReq({
    headers: { authorization: 'Bearer wrong-token' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);
}

async function testChannelNotFound() {
  console.log('  404 when channel not found');

  const deps = {
    channelStore: mockChannelStore({ channels: {} }),
    timedMetadataQueue: mockTimedMetadataQueue(),
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'nonexistent-arn',
    headers: { authorization: 'Bearer admin' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(res.contentType, 'text/plain');
  assert.ok(res.body.includes('channel not found'));
}

async function testQueueUnavailable() {
  console.log('  503 when timedMetadataQueue not wired');

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'test-arn': { arn: 'test-arn' } },
    }),
    timedMetadataQueue: null,
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'test-arn',
    headers: { authorization: 'Bearer admin' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.contentType, 'text/plain');
  assert.ok(res.body.includes('queue not wired'));
}

async function testInvalidPayload() {
  console.log('  400 when queue.enqueue throws (invalid payload)');

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'test-arn': { arn: 'test-arn' } },
    }),
    timedMetadataQueue: mockTimedMetadataQueue({ throwOnEnqueue: true }),
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'test-arn',
    headers: { authorization: 'Bearer admin' },
    body: { payload: null },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.contentType, 'text/plain');
  assert.ok(res.body.includes('invalid payload'));
}

async function testResponseShape() {
  console.log('  Response shape includes ok, id, startMs, channelArn, hls, webrtc');

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'shape-arn': { arn: 'shape-arn' } },
    }),
    timedMetadataQueue: mockTimedMetadataQueue({
      returnEntry: { id: 'id-999', startMs: 9999999, arn: 'shape-arn' },
    }),
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'shape-arn',
    headers: { authorization: 'Bearer admin' },
    body: { payload: 'test' },
  });
  const res = makeRes();

  await handler(req, res);

  const keys = Object.keys(res.body).sort();
  // `hls` and `webrtc` say which audiences the metadata reached.
  assert.deepStrictEqual(keys, ['channelArn', 'hls', 'id', 'ok', 'startMs', 'webrtc']);
  assert.strictEqual(typeof res.body.ok, 'boolean');
  assert.strictEqual(typeof res.body.id, 'string');
  assert.strictEqual(typeof res.body.startMs, 'number');
  assert.strictEqual(typeof res.body.channelArn, 'string');
}

async function testWhenParameterNow() {
  console.log('  when="now" parameter handled by queue.enqueue');

  const queue = mockTimedMetadataQueue({
    returnEntry: { id: 'now-test', startMs: Date.now(), arn: 'arn' },
  });

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'arn': { arn: 'arn' } },
    }),
    timedMetadataQueue: queue,
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'arn',
    headers: { authorization: 'Bearer admin' },
    body: { payload: 'ad', when: 'now' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(queue._enqueued.length, 1);
  assert.strictEqual(queue._enqueued[0].payload.when, 'now');
}

async function testWhenParameterIso8601() {
  console.log('  when=ISO8601 parameter passed to queue');

  const queue = mockTimedMetadataQueue({
    returnEntry: { id: 'iso-test', startMs: Date.now(), arn: 'arn' },
  });

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'arn': { arn: 'arn' } },
    }),
    timedMetadataQueue: queue,
  };

  const handler = post(deps);
  const isoTime = new Date().toISOString();
  const req = makeReq({
    arn: 'arn',
    headers: { authorization: 'Bearer admin' },
    body: { payload: 'ad', when: isoTime },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(queue._enqueued[0].payload.when, isoTime);
}

async function testWhenParameterEpochMs() {
  console.log('  when=epochMs parameter passed to queue');

  const epochMs = Date.now() + 1000;
  const queue = mockTimedMetadataQueue({
    returnEntry: { id: 'epoch-test', startMs: epochMs, arn: 'arn' },
  });

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'arn': { arn: 'arn' } },
    }),
    timedMetadataQueue: queue,
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'arn',
    headers: { authorization: 'Bearer admin' },
    body: { payload: 'ad', when: epochMs },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(queue._enqueued[0].payload.when, epochMs);
}

async function testUrlEncodedArnDecoded() {
  console.log('  URL-encoded ARN decoded correctly');

  const deps = {
    channelStore: mockChannelStore({
      channels: { 'arn:aws:ivs:us-west-2:123:channel/abc': { arn: 'arn:aws:ivs:us-west-2:123:channel/abc' } },
    }),
    timedMetadataQueue: mockTimedMetadataQueue({
      returnEntry: { id: 'url-test', startMs: Date.now(), arn: 'arn:aws:ivs:us-west-2:123:channel/abc' },
    }),
  };

  const handler = post(deps);
  const req = makeReq({
    arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
    headers: { authorization: 'Bearer admin' },
    body: { payload: 'test' },
  });
  const res = makeRes();

  await handler(req, res);

  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(res.body.channelArn, 'arn:aws:ivs:us-west-2:123:channel/abc');
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running /api/channels/:arn/timed-metadata tests...');
  await testPostWithValidPayload();
  await testAuthRequired();
  await testAuthWithInvalidToken();
  await testChannelNotFound();
  await testQueueUnavailable();
  await testInvalidPayload();
  await testResponseShape();
  await testWhenParameterNow();
  await testWhenParameterIso8601();
  await testWhenParameterEpochMs();
  await testUrlEncodedArnDecoded();
  console.log('✅ All timed-metadata API tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
