'use strict';
/**
 * Unit tests for src/api/streams/createStream.js (hub task #2085).
 */

const assert = require('assert');
const createStreamHandler = require('../../../src/api/streams/createStream');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq({ body = {}, ip = '127.0.0.1' } = {}) {
  return { headers: {}, body, ip, connection: { remoteAddress: ip } };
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

function makeMetricsManager(nodeId = 'node-1') {
  const calls = [];
  return {
    nodeId,
    trackStreamActivity: (...args) => calls.push(args),
    get calls() { return calls; },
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
  console.log('createStream.js — POST /api/streams');

  await test('200 returns streamId and name from body', async () => {
    const streams = new Map();
    const mm = makeMetricsManager();
    const h = createStreamHandler(streams, mm);
    const res = makeRes();
    await h(makeReq({ body: { streamName: 'My Stream' } }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(typeof res.body.streamId === 'string');
    assert.strictEqual(res.body.name, 'My Stream');
  });

  await test('defaults name to "Stream N+1" when streamName absent', async () => {
    const streams = new Map([['existing', {}], ['existing2', {}]]);
    const mm = makeMetricsManager();
    const h = createStreamHandler(streams, mm);
    const res = makeRes();
    await h(makeReq({ body: {} }), res);
    assert.strictEqual(res.body.name, 'Stream 3'); // size=2, so "Stream 3"
  });

  await test('adds stream to the streams Map', async () => {
    const streams = new Map();
    const h = createStreamHandler(streams, makeMetricsManager());
    const res = makeRes();
    await h(makeReq({ body: { streamName: 'live' } }), res);
    assert.strictEqual(streams.size, 1);
    const [, entry] = [...streams.entries()][0];
    assert.strictEqual(entry.name, 'live');
    assert.strictEqual(entry.active, true);
    assert.ok(entry.producers instanceof Map);
  });

  await test('calls metricsManager.trackStreamActivity with create action', async () => {
    const streams = new Map();
    const mm = makeMetricsManager();
    const h = createStreamHandler(streams, mm);
    await h(makeReq({ body: { streamName: 'test' } }), makeRes());
    assert.strictEqual(mm.calls.length, 1);
    const [streamId, action] = mm.calls[0];
    assert.ok(typeof streamId === 'string');
    assert.strictEqual(action, 'create');
  });

  await test('streamId uses "stream_" prefix', async () => {
    const streams = new Map();
    const h = createStreamHandler(streams, makeMetricsManager());
    const res = makeRes();
    await h(makeReq({ body: { streamName: 'x' } }), res);
    assert.ok(res.body.streamId.startsWith('stream_'));
  });

  await test('500 on unexpected error', async () => {
    const badMM = {
      nodeId: 'n1',
      trackStreamActivity: () => { throw new Error('metrics crash'); },
    };
    const h = createStreamHandler(new Map(), badMM);
    const res = makeRes();
    await h(makeReq({ body: { streamName: 'x' } }), res);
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
