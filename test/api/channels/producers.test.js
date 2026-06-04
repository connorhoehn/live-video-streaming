'use strict';
/**
 * Unit tests for src/api/channels/producers.js (hub task #2075).
 */

const assert = require('assert');
const producersModule = require('../../../src/api/channels/producers');
const producersHandler = producersModule;
const readinessHandler = producersModule.readinessHandler;

// ── Test doubles ──────────────────────────────────────────────────────────────

const ARN = 'arn:local:channel/ch-1';
const ENCODED_ARN = encodeURIComponent(ARN);

function makeReq(params = {}) {
  return { headers: {}, params: { arn: ENCODED_ARN, ...params } };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _type: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)   { this.body = obj; return this; },
    type(t)     { this._type = t; return this; },
    send(s)     { this.body = typeof s === 'string' ? JSON.parse(s) : s; return this; },
  };
  return res;
}

function makeChannelStore(channel = { arn: ARN }) {
  return { get: async (arn) => (arn === ARN ? channel : null) };
}

function makeRoom(participants = new Map()) {
  return { participants };
}

function makeRoomManager(room = null) {
  return { getRoom: (arn) => (arn === ARN ? room : null) };
}

function makeTransportManager(producers = new Map()) {
  return { getProducer: (id) => producers.get(id) || null };
}

function makeMeshPipeManager(pipedProducers = new Map()) {
  return { pipedProducers };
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
  console.log('producers.js — GET /api/channels/:arn/producers');

  await test('404 when channel not found', async () => {
    const h = producersHandler({
      channelStore: { get: async () => null },
      roomManager: makeRoomManager(),
      transportManager: makeTransportManager(),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 404);
    assert.ok(res.body.error);
  });

  await test('200 with empty producers when room does not exist', async () => {
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(null),
      transportManager: makeTransportManager(),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.producers, []);
  });

  await test('200 with local producers from room participants', async () => {
    const liveProducer = { kind: 'video', appData: { label: 'camera' } };
    const producers = new Map([['prod-1', liveProducer]]);
    const partMeta = new Map([['prod-1', { kind: 'video' }]]);
    const participants = new Map([['part-1', { producers: partMeta }]]);
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(makeRoom(participants)),
      transportManager: makeTransportManager(producers),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.producers.length, 1);
    const p = res.body.producers[0];
    assert.strictEqual(p.id, 'prod-1');
    assert.strictEqual(p.kind, 'video');
    assert.strictEqual(p.participantId, 'part-1');
    assert.strictEqual(p.label, 'camera');
    assert.strictEqual(p.isPiped, false);
  });

  await test('filters out local producers where getProducer returns null', async () => {
    const partMeta = new Map([['prod-dead', { kind: 'audio' }]]);
    const participants = new Map([['part-1', { producers: partMeta }]]);
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(makeRoom(participants)),
      transportManager: makeTransportManager(new Map()), // no live producers
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.producers, []);
  });

  await test('200 with piped producers from meshPipeManager', async () => {
    const piped = new Map([
      ['pipe-1', { roomId: ARN, kind: 'audio', participantId: 'remote-1', label: 'mic' }],
    ]);
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(null),
      transportManager: makeTransportManager(),
      meshPipeManager: makeMeshPipeManager(piped),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.producers.length, 1);
    const p = res.body.producers[0];
    assert.strictEqual(p.id, 'pipe-1');
    assert.strictEqual(p.kind, 'audio');
    assert.strictEqual(p.participantId, 'remote-1');
    assert.strictEqual(p.label, 'mic');
    assert.strictEqual(p.isPiped, true);
  });

  await test('piped producers for a different room are excluded', async () => {
    const piped = new Map([
      ['pipe-x', { roomId: 'arn:local:channel/other', kind: 'video', participantId: 'p1', label: null }],
    ]);
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(null),
      transportManager: makeTransportManager(),
      meshPipeManager: makeMeshPipeManager(piped),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.producers, []);
  });

  await test('200 when meshPipeManager is absent', async () => {
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(null),
      transportManager: makeTransportManager(),
      // meshPipeManager not provided
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.producers, []);
  });

  await test('local producer label falls back to null when appData has no label', async () => {
    const liveProducer = { kind: 'audio', appData: {} };
    const producers = new Map([['prod-2', liveProducer]]);
    const partMeta = new Map([['prod-2', { kind: 'audio' }]]);
    const participants = new Map([['part-1', { producers: partMeta }]]);
    const h = producersHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(makeRoom(participants)),
      transportManager: makeTransportManager(producers),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.producers[0].label, null);
  });

  await test('500 on unexpected error', async () => {
    const h = producersHandler({
      channelStore: { get: async () => { throw new Error('db crash'); } },
      roomManager: makeRoomManager(),
      transportManager: makeTransportManager(),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body.error);
  });

  // ── v3.1 readiness handler ─────────────────────────────────────────────────

  console.log('producers.js — GET /api/channels/:arn/ready');

  function makeTransportManagerWithDtls(producers = new Map(), dtlsByProdId = new Map()) {
    return {
      getProducer: (id) => producers.get(id) || null,
      getTransportForProducer: (id) => {
        const dtls = dtlsByProdId.get(id);
        return dtls ? { transport: { dtlsState: dtls } } : null;
      },
    };
  }

  await test('readiness: 404 when channel not found', async () => {
    const h = readinessHandler({
      channelStore: { get: async () => null },
      roomManager: makeRoomManager(),
      transportManager: makeTransportManager(),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('readiness: state=empty when no producers', async () => {
    const h = readinessHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(null),
      transportManager: makeTransportManager(),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.state, 'empty');
    assert.strictEqual(res.body.totalProducers, 0);
    assert.strictEqual(res.body.readyProducers, 0);
  });

  await test('readiness: state=pending when producers exist but DTLS new', async () => {
    const liveProducer = { kind: 'video' };
    const producers = new Map([['prod-1', liveProducer]]);
    const partMeta = new Map([['prod-1', { kind: 'video' }]]);
    const participants = new Map([['part-1', { producers: partMeta }]]);
    const h = readinessHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(makeRoom(participants)),
      transportManager: makeTransportManagerWithDtls(producers, new Map([['prod-1', 'new']])),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.state, 'pending');
    assert.strictEqual(res.body.totalProducers, 1);
    assert.strictEqual(res.body.readyProducers, 0);
    assert.strictEqual(res.body.participants[0].ready, false);
  });

  await test('readiness: state=ready when at least one DTLS connected', async () => {
    const liveA = { kind: 'video' };
    const liveB = { kind: 'audio' };
    const producers = new Map([['p-a', liveA], ['p-b', liveB]]);
    const partA = new Map([['p-a', { kind: 'video' }]]);
    const partB = new Map([['p-b', { kind: 'audio' }]]);
    const participants = new Map([
      ['alice', { producers: partA }],
      ['bob',   { producers: partB }],
    ]);
    const h = readinessHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(makeRoom(participants)),
      transportManager: makeTransportManagerWithDtls(producers, new Map([
        ['p-a', 'connected'],
        ['p-b', 'new'],
      ])),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.state, 'ready');
    assert.strictEqual(res.body.readyProducers, 1);
    const aliceEntry = res.body.participants.find(p => p.participantId === 'alice');
    assert.strictEqual(aliceEntry.ready, true);
    const bobEntry = res.body.participants.find(p => p.participantId === 'bob');
    assert.strictEqual(bobEntry.ready, false);
  });

  await test('readiness: piped producers count as ready (cross-pod already-established)', async () => {
    const piped = new Map([
      ['pipe-1', { roomId: ARN, kind: 'video', participantId: 'cross-pod-peer', label: null }],
    ]);
    const h = readinessHandler({
      channelStore: makeChannelStore(),
      roomManager: makeRoomManager(null),
      transportManager: makeTransportManager(),
      meshPipeManager: makeMeshPipeManager(piped),
    });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.body.state, 'ready');
    assert.strictEqual(res.body.readyProducers, 1);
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
