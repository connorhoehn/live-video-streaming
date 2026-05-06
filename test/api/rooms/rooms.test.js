'use strict';
/**
 * Unit tests for src/api/rooms/{createRoom,deleteRoom,getRoomInfo,joinRoom}.js
 * (hub task #2090).
 */

const assert = require('assert');
const createRoomHandler  = require('../../../src/api/rooms/createRoom');
const deleteRoomHandler  = require('../../../src/api/rooms/deleteRoom');
const getRoomInfoHandler = require('../../../src/api/rooms/getRoomInfo');
const joinRoomHandler    = require('../../../src/api/rooms/joinRoom');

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

function makeRoom(id = 'room-1') {
  return {
    id,
    metadata: { name: 'Test' },
    settings: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    participants: new Map([['part-1', { metadata: { name: 'Alice' } }]]),
  };
}

function makeRoomManager(room = null) {
  return {
    getRoom: (id) => (id === (room && room.id) ? room : null),
    createRoom: async (opts) => ({ id: 'room-new', ...opts }),
    setRoomRouter: async () => {},
    closeRoom: async () => {},
    joinRoom: async () => {},
    getRoomRouterId: () => 'router-1',
    getAllRooms: () => ({}),
  };
}

const ROOM_ID = 'room-1';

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

// ── getRoomInfo ───────────────────────────────────────────────────────────────

async function main() {
  console.log('getRoomInfo.js');

  await test('404 when room not found', async () => {
    const h = getRoomInfoHandler({ roomManager: makeRoomManager(null) });
    const res = makeRes();
    h({ params: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('307 redirect when clusterAdapter reports non-local room', async () => {
    const clusterAdapter = {
      roomScope: {
        isLocal: () => false,
        getEntity: () => ({ ownerNodeId: 'node-2' }),
      },
    };
    const h = getRoomInfoHandler({ roomManager: makeRoomManager(makeRoom()), clusterAdapter });
    const res = makeRes();
    h({ params: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 307);
    assert.strictEqual(res.body.redirect, true);
    assert.strictEqual(res.body.nodeId, 'node-2');
  });

  await test('200 with room info and participants', async () => {
    const h = getRoomInfoHandler({ roomManager: makeRoomManager(makeRoom()) });
    const res = makeRes();
    h({ params: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.id, ROOM_ID);
    assert.strictEqual(res.body.participants.length, 1);
    assert.strictEqual(res.body.participants[0].id, 'part-1');
  });

  // ── deleteRoom ───────────────────────────────────────────────────────────────

  console.log('deleteRoom.js');

  await test('404 when room not found', async () => {
    const h = deleteRoomHandler({ roomManager: makeRoomManager(null) });
    const res = makeRes();
    await h({ params: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 on success', async () => {
    const h = deleteRoomHandler({ roomManager: makeRoomManager(makeRoom()) });
    const res = makeRes();
    await h({ params: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.message);
  });

  await test('clusterAdapter.release failure is swallowed (still 200)', async () => {
    const clusterAdapter = {
      roomScope: { release: async () => { throw new Error('cluster gone'); } },
    };
    const h = deleteRoomHandler({ roomManager: makeRoomManager(makeRoom()), clusterAdapter });
    const res = makeRes();
    await h({ params: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 200);
  });

  // ── createRoom ───────────────────────────────────────────────────────────────

  console.log('createRoom.js');

  await test('201 with roomId and router info', async () => {
    const router = { id: 'router-1', rtpCapabilities: { codecs: [] } };
    const h = createRoomHandler({ roomManager: makeRoomManager(), router });
    const res = makeRes();
    await h({ body: { metadata: { name: 'live' } } }, res);
    assert.strictEqual(res.statusCode, 201);
    assert.ok(res.body.roomId);
    assert.strictEqual(res.body.router.id, 'router-1');
  });

  await test('clusterAdapter.claim failure is swallowed (still 201)', async () => {
    const router = { id: 'r1', rtpCapabilities: {} };
    const clusterAdapter = {
      roomScope: { claim: async () => { throw new Error('no quorum'); } },
    };
    const h = createRoomHandler({ roomManager: makeRoomManager(), router, clusterAdapter });
    const res = makeRes();
    await h({ body: {} }, res);
    assert.strictEqual(res.statusCode, 201);
  });

  // ── joinRoom ─────────────────────────────────────────────────────────────────

  console.log('joinRoom.js');

  await test('400 when roomId is missing', async () => {
    const h = joinRoomHandler({ roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: { participantId: 'p1' } }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error.includes('roomId'));
  });

  await test('400 when participantId is missing', async () => {
    const h = joinRoomHandler({ roomManager: makeRoomManager() });
    const res = makeRes();
    await h({ body: { roomId: ROOM_ID } }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.error.includes('participantId'));
  });

  await test('307 redirect when clusterAdapter routes to remote node', async () => {
    const clusterAdapter = {
      roomScope: {
        isLocal: () => false,
        route: async () => ({ isLocal: false, nodeId: 'node-2', address: '10.0.0.2', port: 8080 }),
      },
    };
    const h = joinRoomHandler({ roomManager: makeRoomManager(), clusterAdapter });
    const res = makeRes();
    await h({ body: { roomId: ROOM_ID, participantId: 'p1' } }, res);
    assert.strictEqual(res.statusCode, 307);
    assert.strictEqual(res.body.nodeId, 'node-2');
  });

  await test('404 when room not found locally', async () => {
    const h = joinRoomHandler({ roomManager: makeRoomManager(null) });
    const res = makeRes();
    await h({ body: { roomId: ROOM_ID, participantId: 'p1' } }, res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('200 with routerId and rtpCapabilities on success', async () => {
    const router = { id: 'router-1', rtpCapabilities: { codecs: [] } };
    const rm = { ...makeRoomManager(makeRoom()), getRouter: () => router };
    const routerManager = { getRouter: () => router };
    const h = joinRoomHandler({ roomManager: rm, routerManager, router });
    const res = makeRes();
    await h({ body: { roomId: ROOM_ID, participantId: 'p1' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.roomId, ROOM_ID);
    assert.ok(res.body.rtpCapabilities);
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
