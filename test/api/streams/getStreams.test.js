'use strict';
/**
 * Unit tests for src/api/streams/getStreams.js (hub task #2083).
 */

const assert = require('assert');
const getStreamsHandler = require('../../../src/api/streams/getStreams');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq() {
  return { headers: {} };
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

function makeStream(overrides = {}) {
  return {
    id: 'stream-1',
    name: 'Test Stream',
    roomId: 'room-1',
    participantId: 'part-1',
    // streamManager uses 'audio'/'video' as keys; id comes from producer.id
    producers: new Map([
      ['audio', { id: 'audio-prod-1' }],
      ['video', { id: 'video-prod-1' }],
    ]),
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeStreamManager(streams = new Map()) {
  return { getAllStreams: () => streams };
}

function makeRoomManager(rooms = {}) {
  return { getAllRooms: () => rooms };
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
  console.log('getStreams.js — GET /api/streams');

  await test('returns [] when streamManager and roomManager are absent', async () => {
    const h = getStreamsHandler({ nodeId: 'node-1' });
    const res = makeRes();
    h(makeReq(), res);
    assert.deepStrictEqual(res.body, []);
  });

  await test('maps streams from streamManager with correct fields', async () => {
    const stream = makeStream();
    const h = getStreamsHandler({
      nodeId: 'node-1',
      streamManager: makeStreamManager(new Map([['stream-1', stream]])),
    });
    const res = makeRes();
    h(makeReq(), res);
    assert.strictEqual(res.body.length, 1);
    const s = res.body[0];
    assert.strictEqual(s.id, 'stream-1');
    assert.strictEqual(s.name, 'Test Stream');
    assert.strictEqual(s.roomId, 'room-1');
    assert.strictEqual(s.participantId, 'part-1');
    assert.strictEqual(s.hasAudio, true);
    assert.strictEqual(s.hasVideo, true);
    assert.strictEqual(s.active, true);
    assert.strictEqual(s.nodeId, 'node-1');
  });

  await test('hasAudio/hasVideo are false when producers map is empty', async () => {
    const stream = makeStream({ producers: new Map() });
    const h = getStreamsHandler({
      nodeId: 'node-1',
      streamManager: makeStreamManager(new Map([['stream-1', stream]])),
    });
    const res = makeRes();
    h(makeReq(), res);
    assert.strictEqual(res.body[0].hasAudio, false);
    assert.strictEqual(res.body[0].hasVideo, false);
    assert.strictEqual(res.body[0].audioProducerId, undefined);
    assert.strictEqual(res.body[0].videoProducerId, undefined);
  });

  await test('adds participant stream from roomManager when not in streamManager', async () => {
    const participants = new Map([
      ['part-x', {
        producers: new Map([
          ['ap1', { kind: 'audio' }],
          ['vp1', { kind: 'video' }],
        ]),
      }],
    ]);
    const rooms = { 'room-a': { id: 'room-a', participants } };
    const h = getStreamsHandler({
      nodeId: 'node-1',
      roomManager: makeRoomManager(rooms),
    });
    const res = makeRes();
    h(makeReq(), res);
    assert.strictEqual(res.body.length, 1);
    const s = res.body[0];
    assert.strictEqual(s.roomId, 'room-a');
    assert.strictEqual(s.participantId, 'part-x');
    assert.strictEqual(s.hasAudio, true);
    assert.strictEqual(s.hasVideo, true);
    assert.strictEqual(s.isPiped, undefined); // not a piped concept here
    assert.strictEqual(s.nodeId, 'node-1');
  });

  await test('skips roomManager participant if already present in streamManager', async () => {
    const stream = makeStream({ id: 'room-1_part-1', roomId: 'room-1', participantId: 'part-1' });
    const participants = new Map([
      ['part-1', { producers: new Map([['ap1', { kind: 'audio' }]]) }],
    ]);
    const rooms = { 'room-1': { id: 'room-1', participants } };
    const h = getStreamsHandler({
      nodeId: 'node-1',
      streamManager: makeStreamManager(new Map([['s1', stream]])),
      roomManager: makeRoomManager(rooms),
    });
    const res = makeRes();
    h(makeReq(), res);
    // Only the streamManager entry, not a duplicate from roomManager
    assert.strictEqual(res.body.length, 1);
  });

  await test('skips roomManager participants with no producers', async () => {
    const participants = new Map([['part-empty', { producers: new Map() }]]);
    const rooms = { 'room-a': { id: 'room-a', participants } };
    const h = getStreamsHandler({
      nodeId: 'node-1',
      roomManager: makeRoomManager(rooms),
    });
    const res = makeRes();
    h(makeReq(), res);
    assert.deepStrictEqual(res.body, []);
  });

  await test('500 on unexpected error', async () => {
    const h = getStreamsHandler({
      nodeId: 'node-1',
      streamManager: { getAllStreams: () => { throw new Error('db crash'); } },
    });
    const res = makeRes();
    h(makeReq(), res);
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
