'use strict';
/**
 * Unit tests for src/api/stats/getStats.js (hub task #2092).
 */

const assert = require('assert');
const getStatsHandler = require('../../../src/api/stats/getStats');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
  };
  return res;
}

function makeRoomManager(rooms = new Map()) {
  return { rooms };
}

function makeRoom({ participantCount = 0, producerCount = 0, consumerCount = 0 } = {}) {
  const producers = new Map([[
    'part-1',
    new Set(Array.from({ length: producerCount }, (_, i) => `prod-${i}`)),
  ]]);
  const consumers = new Map([[
    'part-1',
    new Set(Array.from({ length: consumerCount }, (_, i) => `cons-${i}`)),
  ]]);
  const participants = new Map(
    Array.from({ length: participantCount }, (_, i) => [`p${i}`, {}])
  );
  return { participants, producers, consumers };
}

function makeTransportManager({ transports = 0, pipeTransports = 0, producers = 0, consumers = 0 } = {}) {
  return {
    transports:     new Map(Array.from({ length: transports }, (_, i) => [`t${i}`, {}])),
    pipeTransports: new Map(Array.from({ length: pipeTransports }, (_, i) => [`pt${i}`, {}])),
    getProducerCount: () => producers,
    getConsumerCount: () => consumers,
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
  console.log('getStats.js — GET /api/stats');

  await test('200 with all zeros when no deps provided', async () => {
    const h = getStatsHandler({});
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.rooms, { rooms: 0, participants: 0, producers: 0, consumers: 0 });
    assert.deepStrictEqual(res.body.transports, { webRtcTransports: 0, serverTransports: 0, serverTransportsByType: {}, pipeTransports: 0, producers: 0, consumers: 0 });
    assert.strictEqual(res.body.load, 0);
  });

  await test('room stats count participants from roomManager', async () => {
    const room = makeRoom({ participantCount: 3, producerCount: 2, consumerCount: 1 });
    const rooms = new Map([['r1', room]]);
    const h = getStatsHandler({ roomManager: makeRoomManager(rooms) });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.body.rooms.rooms, 1);
    assert.strictEqual(res.body.rooms.participants, 3);
    assert.strictEqual(res.body.rooms.producers, 2);
    assert.strictEqual(res.body.rooms.consumers, 1);
  });

  await test('load formula: (webRtc*2)+(producers*5)+(consumers*1)+(participants*2)', async () => {
    const h = getStatsHandler({
      transportManager: makeTransportManager({ transports: 2, producers: 1, consumers: 3 }),
      roomManager: makeRoomManager(new Map([['r1', makeRoom({ participantCount: 2 })]])),
    });
    const res = makeRes();
    await h({}, res);
    // load = (2*2) + (1*5) + (3*1) + (2*2) = 4 + 5 + 3 + 4 = 16
    assert.strictEqual(res.body.load, 16);
  });

  await test('load is capped at 100', async () => {
    // 50 transports × 2 = 100 alone; with producers it would exceed
    const h = getStatsHandler({
      transportManager: makeTransportManager({ transports: 50, producers: 10 }),
    });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.body.load, 100);
  });

  await test('server-side transports (recording, HLS, thumbnail) are counted apart from WebRTC transports', async () => {
    const tm = makeTransportManager();
    tm.transports.set('w1', { type: 'producer' });
    tm.transports.set('w2', { type: 'consumer' });
    tm.transports.set('d1', { type: 'direct-recording' });
    tm.transports.set('d2', { type: 'direct-recording' });
    tm.transports.set('h1', { type: 'plain-hls' });
    const h = getStatsHandler({ transportManager: tm });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.body.transports.webRtcTransports, 2);
    assert.strictEqual(res.body.transports.serverTransports, 3);
    assert.deepStrictEqual(res.body.transports.serverTransportsByType, { 'direct-recording': 2, 'plain-hls': 1 });
    assert.deepStrictEqual(getStatsHandler.liveTransportStats(tm), res.body.transports);
  });

  await test('500 on unexpected error', async () => {
    const h = getStatsHandler({
      roomManager: { rooms: { get size() { throw new Error('crash'); } } },
    });
    const res = makeRes();
    await h({}, res);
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
