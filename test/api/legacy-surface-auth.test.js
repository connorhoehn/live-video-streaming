'use strict';
/**
 * The pre-WHIP HTTP signalling surface is gone, and what remains of the
 * mediasoup-client transport API needs a token scoped to the channel.
 *
 * Before: POST /api/transports/consumer|connect|consume took no auth, so a
 * producer id (which the open socket.io dashboard handed out) was enough to
 * receive anyone's media. /api/rooms and /api/streams were open too.
 *
 * Drives the real /api router over HTTP with stub managers.
 *
 * Run: node --test test/api/legacy-surface-auth.test.js
 */

const { describe, it, before, after } = require('node:test');
// The /api router module holds one module-level express.Router, so build it
// once for the whole file.
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'test-admin-token-legacy';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;

const { sign } = require('../../src/auth/participantTokens');
const apiRouter = require('../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/room-a';
const OTHER_ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/room-b';
const enc = encodeURIComponent;

const calls = { createConsumer: 0, createConsumerTransport: 0, connect: 0 };

function makeDeps() {
  const rooms = new Map();
  rooms.set(ARN, {
    roomId: ARN,
    participants: new Map([['alice', { id: 'alice', producers: new Map([['p-alice', { kind: 'audio' }]]) }]]),
  });
  rooms.set(OTHER_ARN, {
    roomId: OTHER_ARN,
    participants: new Map([['bob', { id: 'bob', producers: new Map([['p-bob', { kind: 'audio' }]]) }]]),
  });
  const transports = new Map([
    ['t-a', { roomId: ARN, type: 'consumer' }],
    ['t-b', { roomId: OTHER_ARN, type: 'consumer' }],
  ]);
  return {
    channelStore: { get: async () => null, resolveByKey: async () => null },
    roomManager: {
      getRoom: (id) => rooms.get(id) || null,
      getAllRooms: () => [...rooms.values()],
      createRoom: async ({ roomId }) => { const r = { roomId, participants: new Map() }; rooms.set(roomId, r); return r; },
    },
    transportManager: {
      transports,
      getTransport: (id) => transports.get(id) || null,
      async createConsumerTransport() { calls.createConsumerTransport++; return { id: 't-new', iceParameters: {}, iceCandidates: [], dtlsParameters: {} }; },
      async connectTransport() { calls.connect++; },
      canConsume: () => true,
      async createConsumer() { calls.createConsumer++; return { id: 'c-1', kind: 'audio', rtpParameters: {}, type: 'simple' }; },
    },
    peerManager: { getAllPeers: () => [{ id: 'sock-1' }], getAllStreamMappings: () => [] },
    callManager: { getAllCalls: () => [], createCall: () => ({ id: 'c', participants: new Map() }) },
    metricsManager: {},
    router: { rtpCapabilities: { codecs: [] } },
  };
}

let server;
let base;

async function call(method, path, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body || {}),
  });
  return res.status;
}

before(async () => {
  const app = express();
  app.use('/api', apiRouter(makeDeps()));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

describe('legacy signalling routes are removed', () => {

  for (const [method, path] of [
    ['POST', '/api/transports/consume'],
    ['POST', '/api/transports/consumer'],
    ['POST', '/api/transports/connect'],
    ['POST', '/api/transports/producer'],
    ['GET', '/api/rooms'],
    ['POST', '/api/rooms/create'],
    ['POST', '/api/rooms/join'],
    ['GET', '/api/rooms/r1'],
    ['DELETE', '/api/rooms/r1'],
    ['GET', '/api/streams'],
    ['POST', '/api/streams/create'],
  ]) {
    it(`${method} ${path} is gone (404), even unauthenticated`, async () => {
      assert.equal(await call(method, path, { body: { transportId: 't-a', producerId: 'p-alice', rtpCapabilities: {} } }), 404);
    });
  }

  it('an unauthenticated consume on the old path never reaches the transport manager', () => {
    assert.equal(calls.createConsumer, 0);
  });

  for (const path of ['/api/peers', '/api/stream-mappings', '/api/clients']) {
    it(`GET ${path} needs the admin token`, async () => {
      assert.equal(await call('GET', path), 401);
      assert.equal(await call('GET', path, { token: ADMIN }), 200);
    });
  }

  it('/api/calls needs the ops token', async () => {
    assert.equal(await call('GET', '/api/calls'), 401);
    assert.equal(await call('POST', '/api/calls', { body: { callerId: 'x', calleeIds: ['y'] } }), 401);
  });
});

describe('channel-scoped transports need a participant token for that channel', () => {
  const consumePath = (arn, tid) => `/api/channels/${enc(arn)}/transports/${tid}/consume`;
  const body = (producerId) => ({ producerId, rtpCapabilities: { codecs: [] } });
  let tokenA;
  let tokenB;

  before(async () => {
    tokenA = sign({ arn: ARN, role: 'subscriber', participantId: 'viewer-a' });
    tokenB = sign({ arn: OTHER_ARN, role: 'subscriber', participantId: 'viewer-b' });
    calls.createConsumer = 0;
    calls.createConsumerTransport = 0;
    calls.connect = 0;
  });

  it('unauthenticated consume → 401 and no consumer is created', async () => {
    assert.equal(await call('POST', consumePath(ARN, 't-a'), { body: body('p-alice') }), 401);
    assert.equal(calls.createConsumer, 0);
  });

  it('unauthenticated consumer-transport create → 401', async () => {
    assert.equal(await call('POST', `/api/channels/${enc(ARN)}/transports`, { body: { role: 'consumer' } }), 401);
    assert.equal(calls.createConsumerTransport, 0);
  });

  it('unauthenticated connect → 401', async () => {
    assert.equal(await call('POST', `/api/channels/${enc(ARN)}/transports/t-a/connect`, { body: { dtlsParameters: {} } }), 401);
    assert.equal(calls.connect, 0);
  });

  it('a token for another channel → 403', async () => {
    assert.equal(await call('POST', consumePath(ARN, 't-a'), { token: tokenB, body: body('p-alice') }), 403);
    assert.equal(calls.createConsumer, 0);
  });

  it('a transport from another channel → 403', async () => {
    assert.equal(await call('POST', consumePath(ARN, 't-b'), { token: tokenA, body: body('p-alice') }), 403);
    assert.equal(calls.createConsumer, 0);
  });

  it("a producer from another channel → 403 (a producer id alone is not enough)", async () => {
    assert.equal(await call('POST', consumePath(ARN, 't-a'), { token: tokenA, body: body('p-bob') }), 403);
    assert.equal(calls.createConsumer, 0);
  });

  it('a scoped token, own transport, own producer → 200', async () => {
    assert.equal(await call('POST', consumePath(ARN, 't-a'), { token: tokenA, body: body('p-alice') }), 200);
    assert.equal(calls.createConsumer, 1);
  });

  it('a scoped token can create a consumer transport', async () => {
    assert.equal(await call('POST', `/api/channels/${enc(ARN)}/transports`, { token: tokenA, body: { role: 'consumer' } }), 200);
    assert.equal(calls.createConsumerTransport, 1);
  });
});
