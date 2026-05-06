'use strict';
/**
 * Unit tests for src/api/pipe-transports/{cleanup,pipe-produce}.js
 * (hub task #2101).
 */

const assert = require('assert');
const cleanupHandler     = require('../../../src/api/pipe-transports/cleanup');
const pipeProdHandler    = require('../../../src/api/pipe-transports/pipe-produce');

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

function makeRoom({ producers = new Map(), isPiped = true } = {}) {
  const participants = new Map();
  return {
    id: 'room-1',
    participants,
    producers: new Map(),
    consumers: new Map(),
    addParticipant(id, meta) {
      participants.set(id, { producers: new Map(), metadata: meta });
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

// ── pipe-transports/cleanup ───────────────────────────────────────────────────

async function main() {
  console.log('pipe-transports/cleanup.js');

  await test('400 when required fields are missing', async () => {
    const h = cleanupHandler({ roomManager: {}, transportManager: { pipeTransports: new Map() }, nodeId: 'n1' });
    const res = makeRes();
    await h({ body: { participantId: 'p1', roomId: 'r1' } }, res); // missing originalProducerId
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('200 with producerClosed=false when room not found', async () => {
    const rm = { getRoom: () => null };
    const h = cleanupHandler({ roomManager: rm, transportManager: { pipeTransports: new Map() }, nodeId: 'n1' });
    const res = makeRes();
    await h({ body: { originalProducerId: 'op1', participantId: 'p1', roomId: 'r1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.producerClosed, false);
    assert.strictEqual(res.body.participantRemoved, false);
  });

  await test('200 removes matching producer and sets producerClosed=true', async () => {
    const room = makeRoom();
    const participant = { producers: new Map([['prod-piped', { originalProducerId: 'op1', isPiped: true }]]), metadata: { isPiped: true } };
    room.participants.set('p1', participant);
    room.producers.set('p1', new Set(['prod-piped']));
    const rm = { getRoom: () => room };
    const h = cleanupHandler({ roomManager: rm, transportManager: { pipeTransports: new Map() }, nodeId: 'n1' });
    const res = makeRes();
    await h({ body: { originalProducerId: 'op1', participantId: 'p1', roomId: 'r1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.producerClosed, true);
    assert.strictEqual(res.body.participantRemoved, true); // no producers left + isPiped
    assert.ok(!room.participants.has('p1'));
  });

  await test('200 removes producer but keeps participant when more producers remain', async () => {
    const room = makeRoom();
    const participant = {
      producers: new Map([
        ['prod-piped', { originalProducerId: 'op1', isPiped: true }],
        ['prod-other', { originalProducerId: 'op2', isPiped: true }],
      ]),
      metadata: { isPiped: true },
    };
    room.participants.set('p1', participant);
    const rm = { getRoom: () => room };
    const h = cleanupHandler({ roomManager: rm, transportManager: { pipeTransports: new Map() }, nodeId: 'n1' });
    const res = makeRes();
    await h({ body: { originalProducerId: 'op1', participantId: 'p1', roomId: 'r1' } }, res);
    assert.strictEqual(res.body.producerClosed, true);
    assert.strictEqual(res.body.participantRemoved, false); // still has prod-other
    assert.ok(room.participants.has('p1'));
  });

  await test('500 on unexpected error', async () => {
    const h = cleanupHandler({
      roomManager: { getRoom: () => { throw new Error('db crash'); } },
      transportManager: { pipeTransports: new Map() },
      nodeId: 'n1',
    });
    const res = makeRes();
    await h({ body: { originalProducerId: 'op1', participantId: 'p1', roomId: 'r1' } }, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── pipe-transports/pipe-produce ──────────────────────────────────────────────

  console.log('pipe-transports/pipe-produce.js');

  await test('400 when kind is missing', async () => {
    const h = pipeProdHandler({ transportManager: {}, nodeId: 'n1' });
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { rtpParameters: {} } }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('404 when pipe transport not found', async () => {
    const h = pipeProdHandler({ transportManager: { getPipeTransport: () => null }, nodeId: 'n1' });
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { kind: 'video', rtpParameters: {} } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with producer id+kind from transport.produce()', async () => {
    const producer = { id: 'local-prod-1', kind: 'video' };
    const pipeTransportInfo = { transport: { produce: async () => producer } };
    const tm = { getPipeTransport: () => pipeTransportInfo, pipeTransports: new Map() };
    const h = pipeProdHandler({ transportManager: tm, nodeId: 'n1' });
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { kind: 'video', rtpParameters: {}, originalProducerId: 'op1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, 'local-prod-1');
    assert.strictEqual(res.body.kind, 'video');
    assert.strictEqual(res.body.originalProducerId, 'op1');
  });

  await test('500 when transport.produce throws', async () => {
    const pipeTransportInfo = { transport: { produce: async () => { throw new Error('mediasoup err'); } } };
    const tm = { getPipeTransport: () => pipeTransportInfo };
    const h = pipeProdHandler({ transportManager: tm, nodeId: 'n1' });
    const res = makeRes();
    await h({ params: { transportId: 'pt-1' }, body: { kind: 'video', rtpParameters: {} } }, res);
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
