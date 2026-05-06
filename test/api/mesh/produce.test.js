'use strict';
/**
 * Unit tests for src/api/mesh/produce.js (hub task #2096).
 */

const assert = require('assert');
const produceHandler = require('../../../src/api/mesh/produce');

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

const VALID_BODY = {
  sourceNodeId: 'node-2',
  originalProducerId: 'orig-prod-1',
  id: 'piped-prod-1',
  kind: 'video',
  rtpParameters: { codecs: [] },
  paused: false,
  roomId: 'room-1',
  participantId: 'part-remote',
};

function makeMeshPipeManager(result = { id: 'piped-prod-1' }) {
  return {
    handleRemoteProduce: async () => result,
  };
}

function makeRoomManager(existingRoom = null) {
  const rooms = new Map(existingRoom ? [['room-1', existingRoom]] : []);
  return {
    getRoom: (id) => rooms.get(id) || null,
    createRoom: async ({ roomId }) => {
      const r = { id: roomId, participants: new Map() };
      rooms.set(roomId, r);
      return r;
    },
  };
}

function makeRoom() {
  return { id: 'room-1', participants: new Map() };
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
  console.log('mesh/produce.js — POST /api/mesh/pipe/produce');

  await test('400 when sourceNodeId is missing', async () => {
    const h = produceHandler({ meshPipeManager: makeMeshPipeManager(), nodeId: 'n1' });
    const res = makeRes();
    const { sourceNodeId: _, ...body } = VALID_BODY;
    await h({ body }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error);
  });

  await test('400 when rtpParameters is missing', async () => {
    const h = produceHandler({ meshPipeManager: makeMeshPipeManager(), nodeId: 'n1' });
    const res = makeRes();
    const { rtpParameters: _, ...body } = VALID_BODY;
    await h({ body }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('200 and returns result from handleRemoteProduce (no room tracking)', async () => {
    const result = { id: 'piped-prod-1', kind: 'video' };
    const h = produceHandler({ meshPipeManager: makeMeshPipeManager(result), nodeId: 'n1' });
    const res = makeRes();
    const { roomId: _, participantId: __, ...body } = VALID_BODY;
    await h({ body }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, result);
  });

  await test('creates room when it does not exist and roomId+participantId provided', async () => {
    const rm = makeRoomManager(null);
    const h = produceHandler({
      meshPipeManager: makeMeshPipeManager(),
      roomManager: rm,
      nodeId: 'n1',
    });
    const res = makeRes();
    await h({ body: VALID_BODY }, res);
    assert.strictEqual(res.statusCode, 200);
    const room = rm.getRoom('room-1');
    assert.ok(room, 'room should have been created');
    assert.ok(room.participants.has('part-remote'));
  });

  await test('adds participant to existing room and registers producer', async () => {
    const room = makeRoom();
    const rm = makeRoomManager(room);
    const h = produceHandler({
      meshPipeManager: makeMeshPipeManager({ id: 'piped-prod-1' }),
      roomManager: rm,
      nodeId: 'n1',
    });
    const res = makeRes();
    await h({ body: VALID_BODY }, res);
    const participant = room.participants.get('part-remote');
    assert.ok(participant, 'participant should be in room');
    assert.ok(participant.producers.has('piped-prod-1'));
    assert.strictEqual(participant.producers.get('piped-prod-1').isPiped, true);
  });

  await test('emits producer.added event via streamEventsHub', async () => {
    const events = [];
    const streamEventsHub = { emit: (...args) => events.push(args) };
    const h = produceHandler({
      meshPipeManager: makeMeshPipeManager({ id: 'piped-prod-1' }),
      roomManager: makeRoomManager(makeRoom()),
      streamEventsHub,
      nodeId: 'n1',
    });
    const res = makeRes();
    await h({ body: VALID_BODY }, res);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0][0], 'room-1');
    assert.strictEqual(events[0][1], 'producer.added');
    assert.strictEqual(events[0][2].isPiped, true);
  });

  await test('500 when handleRemoteProduce throws', async () => {
    const h = produceHandler({
      meshPipeManager: { handleRemoteProduce: async () => { throw new Error('pipe fail'); } },
      nodeId: 'n1',
    });
    const res = makeRes();
    await h({ body: VALID_BODY }, res);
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
