'use strict';
/**
 * Unit tests for src/api/channels/timedMetadata.js (hub task #2079).
 */

const assert = require('assert');

// ADMIN_TOKEN is now required (no 'admin' fallback) — set it before importing
// the route module so its env reads see a configured value during tests.
process.env.ADMIN_TOKEN = 'admin';

const { post: rawPost } = require('../../../src/api/channels/timedMetadata');

// These tests exercise auth, validation and the response shape; the channel
// is live on this pod (its HLS muxer runs here) unless a test says otherwise.
const LIVE_MUXER = { isRunning: () => true };
const post = (deps) => rawPost({ hlsMuxer: LIVE_MUXER, ...deps });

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

function makeQueue(entry = { id: 'meta-1', startMs: 1000 }, { throws = false } = {}) {
  return {
    enqueue: (arn, body) => {
      if (throws) throw new Error('invalid payload');
      return entry;
    },
  };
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
  console.log('timedMetadata.js — POST /api/channels/:arn/timed-metadata');

  await test('401 when Authorization header is absent', async () => {
    const h = post({ channelStore: makeChannelStore(), timedMetadataQueue: makeQueue() });
    const res = makeRes();
    await h(makeReq({ authorization: '' }), res);
    assert.strictEqual(res.statusCode, 401);
  });

  await test('401 when Authorization token is wrong', async () => {
    const h = post({ channelStore: makeChannelStore(), timedMetadataQueue: makeQueue() });
    const res = makeRes();
    await h(makeReq({ authorization: 'Bearer wrong' }), res);
    assert.strictEqual(res.statusCode, 401);
  });

  await test('404 when channel not found', async () => {
    const h = post({ channelStore: { get: async () => null }, timedMetadataQueue: makeQueue() });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('503 when timedMetadataQueue is not wired', async () => {
    const h = post({ channelStore: makeChannelStore(), timedMetadataQueue: null });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('400 when queue.enqueue throws', async () => {
    const h = post({
      channelStore: makeChannelStore(),
      timedMetadataQueue: makeQueue(null, { throws: true }),
    });
    const res = makeRes();
    await h(makeReq({ body: { payload: 'bad' } }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body, 'invalid payload');
  });

  await test('202 with correct shape on success', async () => {
    const entry = { id: 'meta-42', startMs: 9999 };
    const h = post({ channelStore: makeChannelStore(), timedMetadataQueue: makeQueue(entry) });
    const res = makeRes();
    await h(makeReq({ body: { payload: 'hello' } }), res);
    assert.strictEqual(res.statusCode, 202);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.id, 'meta-42');
    assert.strictEqual(res.body.startMs, 9999);
    assert.strictEqual(res.body.channelArn, ARN);
  });

  await test('channelArn in response is the decoded ARN', async () => {
    const h = post({ channelStore: makeChannelStore(), timedMetadataQueue: makeQueue() });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 202);
    assert.strictEqual(res.body.channelArn, ARN);
  });

  await test('500 on unexpected error (channelStore throws)', async () => {
    const h = post({
      channelStore: { get: async () => { throw new Error('db crash'); } },
      timedMetadataQueue: makeQueue(),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 500);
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
