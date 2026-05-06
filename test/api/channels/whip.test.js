'use strict';
/**
 * Unit tests for src/api/channels/whip.js (WHIP ingest handler).
 */

const assert = require('assert');

// ── require.cache stubs before loading whip.js ────────────────────────────────

let isDrainingFlag = false;
require.cache[require.resolve('../../../src/cluster/lifecycle')] = {
  id: require.resolve('../../../src/cluster/lifecycle'),
  filename: require.resolve('../../../src/cluster/lifecycle'),
  loaded: true,
  exports: { isDraining: () => isDrainingFlag },
};

require.cache[require.resolve('../../../src/auth/bearerAuth')] = {
  id: require.resolve('../../../src/auth/bearerAuth'),
  filename: require.resolve('../../../src/auth/bearerAuth'),
  loaded: true,
  exports: () => () => (req, res, next) => next(),
};

const fakeParseResult = {
  parsed: { media: [{ type: 'audio' }, { type: 'video' }] },
  dtlsParameters: { fingerprints: [], role: 'auto' },
  mediaPlans: [
    { kind: 'audio', rtpParameters: {} },
    { kind: 'video', rtpParameters: {} },
  ],
};
require.cache[require.resolve('../../../src/whip/sdpUtils')] = {
  id: require.resolve('../../../src/whip/sdpUtils'),
  filename: require.resolve('../../../src/whip/sdpUtils'),
  loaded: true,
  exports: {
    parseOffer: () => fakeParseResult,
    buildAnswer: () => 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\n',
  },
};

const whipFactory = require('../../../src/api/channels/whip');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _headers: {},
    _contentType: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
    set(k, v)    { this._headers[k] = v; return this; },
    type(t)      { this._contentType = t; return this; },
    send(s)      { this.body = s; return this; },
  };
  return res;
}

function makeReq({ arn = 'arn:test:channel', body = 'v=0\r\n', query = {} } = {}) {
  return { params: { arn: encodeURIComponent(arn) }, body, query, headers: {} };
}

function makeDeps({ roomExists = false } = {}) {
  const room = { participants: new Map() };
  const tInfo = { id: 'transport-1', ip: '10.0.0.1', port: 5000 };
  const producer = { id: 'prod-1', kind: 'audio', observer: { once: () => {} } };
  return {
    channelStore: {},
    roomManager: {
      getRoom: () => roomExists ? room : null,
      createRoom: async () => room,
      addProducerToParticipant: async () => {},
    },
    transportManager: {
      createProducerTransport: async () => tInfo,
      connectTransport: async () => {},
      createProducer: async () => ({ id: 'prod-1' }),
      getProducer: () => producer,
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
  console.log('whip.js — POST /api/channels/:arn/whip');

  await test('503 when lifecycle is draining', async () => {
    isDrainingFlag = true;
    const h = whipFactory(makeDeps())[1];
    const res = makeRes();
    await h(makeReq(), res);
    isDrainingFlag = false;
    assert.strictEqual(res.statusCode, 503);
  });

  await test('415 when body is not a valid SDP string', async () => {
    const h = whipFactory(makeDeps())[1];
    const res = makeRes();
    await h(makeReq({ body: '{}' }), res);
    assert.strictEqual(res.statusCode, 415);
  });

  await test('307 redirect when clusterAdapter owns arn on another node', async () => {
    const deps = {
      ...makeDeps(),
      clusterAdapter: {
        roomScope: {
          getEntity: () => ({ ownerNodeId: 'node-2' }),
          isLocal: () => false,
        },
      },
    };
    const h = whipFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 307);
    assert.strictEqual(res.body.nodeId, 'node-2');
  });

  await test('201 with Location header and SDP answer body (new room)', async () => {
    const h = whipFactory(makeDeps())[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 201);
    assert.ok(res._headers['Location'], 'Location header should be set');
    assert.ok(typeof res.body === 'string' && res.body.startsWith('v=0'));
  });

  await test('reuses existing room without calling createRoom', async () => {
    let createRoomCalled = false;
    const deps = makeDeps({ roomExists: true });
    const origCreate = deps.roomManager.createRoom;
    deps.roomManager.createRoom = async (...args) => { createRoomCalled = true; return origCreate(...args); };
    const h = whipFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(createRoomCalled, false);
  });

  await test('claims cluster ownership after creating new room', async () => {
    let claimCalled = false;
    const deps = {
      ...makeDeps(),
      clusterAdapter: {
        roomScope: {
          getEntity: () => null,
          isLocal: () => true,
          claim: async () => { claimCalled = true; },
        },
      },
    };
    const h = whipFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(claimCalled, true);
  });

  await test('emits producer.added events when streamEventsHub present', async () => {
    const emitted = [];
    const deps = {
      ...makeDeps(),
      streamEventsHub: { emit: (arn, event, data) => emitted.push({ arn, event, data }) },
    };
    const h = whipFactory(deps)[1];
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 201);
    const added = emitted.filter(e => e.event === 'producer.added');
    assert.ok(added.length > 0, 'should emit at least one producer.added');
  });

  await test('500 on unexpected error during room/transport setup', async () => {
    const deps = makeDeps();
    deps.roomManager.createRoom = async () => { throw new Error('room crash'); };
    const h = whipFactory(deps)[1];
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
