'use strict';
/**
 * Unit tests for src/api/transports/{connectTransport,createConsumerTransport,
 * createProducerTransport,consume,produce}.js
 */

const assert = require('assert');
const connectHandler      = require('../../../src/api/transports/connectTransport');
const createConsumerH     = require('../../../src/api/transports/createConsumerTransport');
const createProducerH     = require('../../../src/api/transports/createProducerTransport');
const produceHandler      = require('../../../src/api/transports/produce');
const consumeHandler      = require('../../../src/api/transports/consume');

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

const FAKE_TRANSPORT = {
  id: 'transport-1',
  iceParameters: { usernameFragment: 'uf', password: 'pw', iceLite: false },
  iceCandidates: [],
  dtlsParameters: { fingerprints: [], role: 'auto' },
};

const VALID_DTLS = { fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }] };

function makeTransportManager() {
  return {
    getTransport: (id) => id === 'transport-1' ? FAKE_TRANSPORT : null,
    connectTransport: async () => {},
    createConsumerTransport: async () => FAKE_TRANSPORT,
    createProducerTransport: async () => FAKE_TRANSPORT,
    getProducerById: async (id) => id === 'prod-1' ? { id: 'prod-1', kind: 'video' } : null,
    createConsumer: async (transportId, { producerId }) => ({
      id: 'consumer-1',
      producerId,
      kind: 'video',
      rtpParameters: {},
      type: 'simple',
      producerPaused: false,
    }),
  };
}

function makeRoomManager({ hasRoom = true, hasParticipant = true } = {}) {
  return {
    getRoom: (id) => hasRoom ? { id } : null,
    getParticipant: (roomId, participantId) => hasParticipant ? { id: participantId } : null,
    addTransportToParticipant: () => {},
    getParticipant: (roomId, pid) => hasParticipant ? { id: pid } : null,
    addConsumerToParticipant: async () => {},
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

// ── connectTransport ──────────────────────────────────────────────────────────

async function main() {
  console.log('connectTransport.js');

  await test('400 when dtlsParameters missing', async () => {
    const h = connectHandler({ transportManager: makeTransportManager() });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1' } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('400 when fingerprints array is empty', async () => {
    const h = connectHandler({ transportManager: makeTransportManager() });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', dtlsParameters: { fingerprints: [] } } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('404 when transport not found', async () => {
    const h = connectHandler({ transportManager: makeTransportManager() });
    const res = makeRes();
    await h({ body: { transportId: 'unknown', dtlsParameters: VALID_DTLS } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 success on valid connect', async () => {
    const h = connectHandler({ transportManager: makeTransportManager() });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', dtlsParameters: VALID_DTLS } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
  });

  await test('500 when connectTransport throws', async () => {
    const tm = { ...makeTransportManager(), getTransport: () => FAKE_TRANSPORT, connectTransport: async () => { throw new Error('mediasoup err'); } };
    const h = connectHandler({ transportManager: tm });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', dtlsParameters: VALID_DTLS } }, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── createConsumerTransport ────────────────────────────────────────────────

  console.log('createConsumerTransport.js');

  await test('200 without room validation when roomId absent', async () => {
    const h = createConsumerH({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'transport-1');
  });

  await test('404 when room not found', async () => {
    const h = createConsumerH({ transportManager: makeTransportManager(), roomManager: makeRoomManager({ hasRoom: false }) });
    const res = makeRes();
    await h({ body: { roomId: 'room-x' } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('404 when participant not found in room', async () => {
    const h = createConsumerH({ transportManager: makeTransportManager(), roomManager: makeRoomManager({ hasParticipant: false }) });
    const res = makeRes();
    await h({ body: { roomId: 'room-1', participantId: 'unknown' } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with room+participant tracking when both provided', async () => {
    let trackCalled = false;
    const rm = { ...makeRoomManager(), addTransportToParticipant: () => { trackCalled = true; } };
    const h = createConsumerH({ transportManager: makeTransportManager(), roomManager: rm });
    const res = makeRes();
    await h({ body: { roomId: 'room-1', participantId: 'p1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(trackCalled, true);
  });

  // ── createProducerTransport ────────────────────────────────────────────────

  console.log('createProducerTransport.js');

  await test('200 without room when roomId absent', async () => {
    const h = createProducerH({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'transport-1');
  });

  await test('404 when room not found', async () => {
    const h = createProducerH({ transportManager: makeTransportManager(), roomManager: makeRoomManager({ hasRoom: false }) });
    const res = makeRes();
    await h({ body: { roomId: 'room-x' } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  // ── consume ────────────────────────────────────────────────────────────────

  console.log('consume.js');

  await test('400 when producerId or rtpCapabilities missing', async () => {
    const h = consumeHandler({ transportManager: makeTransportManager(), roomManager: makeRoomManager(), router: { canConsume: () => true } });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1' } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('404 when producer not found locally or piped', async () => {
    const h = consumeHandler({ transportManager: makeTransportManager(), roomManager: makeRoomManager(), router: { canConsume: () => true } });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', producerId: 'unknown', rtpCapabilities: {} } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('400 when canConsume returns false', async () => {
    const h = consumeHandler({ transportManager: makeTransportManager(), roomManager: makeRoomManager(), router: { canConsume: () => false } });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', producerId: 'prod-1', rtpCapabilities: {} } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('200 with consumer shape on success', async () => {
    const h = consumeHandler({ transportManager: makeTransportManager(), roomManager: makeRoomManager(), router: { canConsume: () => true } });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', producerId: 'prod-1', rtpCapabilities: {} } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'consumer-1');
    assert.strictEqual(res.body.producerId, 'prod-1');
    assert.strictEqual(res.body.kind, 'video');
  });

  await test('500 when createConsumer throws', async () => {
    const tm = { ...makeTransportManager(), createConsumer: async () => { throw new Error('mediasoup crash'); } };
    const h = consumeHandler({ transportManager: tm, roomManager: makeRoomManager(), router: { canConsume: () => true } });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', producerId: 'prod-1', rtpCapabilities: {} } }, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── produce ────────────────────────────────────────────────────────────────

  console.log('produce.js');

  await test('400 when kind or rtpParameters missing', async () => {
    const h = produceHandler({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1' } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('200 returns producer id on success (no room)', async () => {
    const tm = { ...makeTransportManager(), createProducer: async () => ({ id: 'new-prod-1' }) };
    const h = produceHandler({ transportManager: tm, roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', kind: 'audio', rtpParameters: {} } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'new-prod-1');
  });

  await test('200 adds producer to room when roomId+participantId provided', async () => {
    let addCalled = false;
    const tm = { ...makeTransportManager(), createProducer: async () => ({ id: 'new-prod-2' }) };
    const rm = { ...makeRoomManager(), addProducerToParticipant: async () => { addCalled = true; } };
    const h = produceHandler({ transportManager: tm, roomManager: rm });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', kind: 'video', rtpParameters: {}, roomId: 'room-1', participantId: 'p1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(addCalled, true);
  });

  await test('500 when createProducer throws', async () => {
    const tm = { ...makeTransportManager(), createProducer: async () => { throw new Error('producer err'); } };
    const h = produceHandler({ transportManager: tm, roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: { transportId: 'transport-1', kind: 'audio', rtpParameters: {} } }, res);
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
