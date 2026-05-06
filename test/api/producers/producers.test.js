'use strict';
/**
 * Unit tests for src/api/producers/index.js (GET /api/producers).
 */

const assert = require('assert');
const producersHandler = require('../../../src/api/producers/index');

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
  console.log('producers/index.js — GET /api/producers');

  await test('returns empty array when no rooms', async () => {
    const h = producersHandler({ roomManager: makeRoomManager(), nodeId: 'n1' });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, []);
  });

  await test('returns local producers with correct shape', async () => {
    const rooms = {
      'room-1': {
        participants: {
          'p1': {
            producers: {
              'prod-audio': { kind: 'audio', isPiped: false },
              'prod-video': { kind: 'video', isPiped: false },
            },
          },
        },
      },
    };
    const h = producersHandler({ roomManager: makeRoomManager(rooms), nodeId: 'n1' });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.length, 2);
    const audio = res.body.find(p => p.kind === 'audio');
    assert.strictEqual(audio.id, 'prod-audio');
    assert.strictEqual(audio.participantId, 'p1');
    assert.strictEqual(audio.roomId, 'room-1');
    assert.strictEqual(audio.nodeId, 'n1');
  });

  await test('filters out piped producers', async () => {
    const rooms = {
      'room-1': {
        participants: {
          'p1': {
            producers: {
              'local-prod': { kind: 'video', isPiped: false },
              'piped-prod': { kind: 'video', isPiped: true },
            },
          },
        },
      },
    };
    const h = producersHandler({ roomManager: makeRoomManager(rooms), nodeId: 'n1' });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.body.length, 1);
    assert.strictEqual(res.body[0].id, 'local-prod');
  });

  await test('aggregates producers across multiple rooms and participants', async () => {
    const rooms = {
      'room-a': {
        participants: {
          'p1': { producers: { 'prod-1': { kind: 'audio', isPiped: false } } },
        },
      },
      'room-b': {
        participants: {
          'p2': { producers: { 'prod-2': { kind: 'video', isPiped: false } } },
          'p3': { producers: { 'prod-3': { kind: 'audio', isPiped: false } } },
        },
      },
    };
    const h = producersHandler({ roomManager: makeRoomManager(rooms), nodeId: 'n1' });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.body.length, 3);
  });

  await test('500 when getAllRooms throws', async () => {
    const rm = { getAllRooms: () => { throw new Error('db crash'); } };
    const h = producersHandler({ roomManager: rm, nodeId: 'n1' });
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
