/**
 * Unit tests for GetStream + StopStream endpoints
 * (IVS parity, Wave 7 hub — VNL drop-in coverage, G10)
 *
 * Coverage:
 *   1.  GetStream: 200 + state=LIVE on a channel with an active producer
 *   2.  GetStream: 200 + state=OFFLINE when room has no active producers
 *   3.  GetStream: 404 on unknown arn
 *   4.  GetStream: 401 with no token
 *   5.  GetStream: 200 with admin token
 *   6.  GetStream: viewerCount populated from ViewerTracker
 *   7.  GetStream: piped producer (meshPipeManager) counts as LIVE
 *   8.  StopStream: 200 + stoppedAt on a LIVE channel
 *   9.  StopStream: 404 when channel is unknown
 *  10.  StopStream: 409 when channel has no active stream on this pod
 *  11.  StopStream: 401 with no admin token
 *  12.  StopStream: producers closed + leaveRoom called
 *  13.  StopStream: a participant id also live in another channel is
 *       removed from this channel and kept in the other
 */

'use strict';

const assert = require('assert');

process.env.ADMIN_TOKEN = 'test-admin-secret';

const { getStream, stopStream, _internals } = require('../../../src/api/channels/stream-actions');
const { inspectLiveness } = _internals;

// ── Test doubles ──────────────────────────────────────────────────────────────

const ADMIN_HDR = { authorization: 'Bearer test-admin-secret' };
const TEST_ARN = 'arn:aws:ivs:us-east-1:123456789012:channel/testchan';

function makeReq({ arn = TEST_ARN, headers = ADMIN_HDR, body = {} } = {}) {
  return {
    params: { arn: encodeURIComponent(arn) },
    headers,
    body,
    log: {
      child() { return this; },
      info() {},
      warn() {},
      error() {},
    },
  };
}

function makeRes() {
  const r = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    set(k, v) { this.headers[k] = v; return this; },
  };
  return r;
}

function mockChannelStore({ channels = {} } = {}) {
  return {
    async get(arn) { return channels[arn] || null; },
  };
}

/**
 * Build a mock RoomManager with one participant that has one producer.
 * @param {string} arn
 * @param {string} producerId
 * @param {string} participantId
 */
function mockRoomWithProducer(arn, producerId = 'prod-1', participantId = 'pid-1') {
  const producers = new Map([[producerId, { kind: 'video' }]]);
  const participants = new Map([[participantId, { producers }]]);
  const room = { participants };
  return {
    getRoom(id) { return id === arn ? room : null; },
    async leaveRoom() { participants.delete(participantId); return true; },
  };
}

function mockEmptyRoomManager() {
  return { getRoom() { return null; } };
}

function mockTransportManager({ liveProducerIds = [] } = {}) {
  return {
    getProducer(id) {
      if (liveProducerIds.includes(id)) return { id, closed: false };
      return null;
    },
    transports: new Map(),
  };
}

function mockChannelRouter({ ownerNodeId = 'node-1', claimedAt = '2026-06-11T10:00:00.000Z' } = {}) {
  return {
    async getOwnerNodeId() { return ownerNodeId; },
    resolveRoute(arn) {
      if (!ownerNodeId) return null;
      return { arn, ownerNodeId, claimedAt };
    },
    async release() {},
  };
}

function mockViewerTracker(count = 0) {
  return {
    async getViewerCount() { return count; },
  };
}

// ── GetStream tests ───────────────────────────────────────────────────────────

async function testGetStreamLive() {
  console.log('  1. GetStream: 200 + state=LIVE with active producer');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockRoomWithProducer(arn, 'prod-1', 'pid-1'),
    transportManager: mockTransportManager({ liveProducerIds: ['prod-1'] }),
    channelRouter: mockChannelRouter({ ownerNodeId: 'node-1', claimedAt: '2026-06-11T10:00:00.000Z' }),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200 got ${res.statusCode}`);
  assert.strictEqual(res.body.arn, arn);
  assert.strictEqual(res.body.state, 'LIVE');
  assert.strictEqual(res.body.startTime, '2026-06-11T10:00:00.000Z');
  assert.deepStrictEqual(res.body.channel, { arn });
}

async function testGetStreamOffline() {
  console.log('  2. GetStream: 200 + state=OFFLINE when no active producers');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    // Room exists but the single producer is not in the transport manager
    roomManager: mockRoomWithProducer(arn, 'prod-dead', 'pid-1'),
    transportManager: mockTransportManager({ liveProducerIds: [] }), // prod-dead not live
    channelRouter: mockChannelRouter({ ownerNodeId: 'node-1' }),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.state, 'OFFLINE');
  assert.strictEqual(res.body.startTime, null);
}

async function testGetStream404() {
  console.log('  3. GetStream: 404 on unknown arn');

  const deps = {
    channelStore: mockChannelStore({ channels: {} }),
    roomManager: mockEmptyRoomManager(),
    transportManager: mockTransportManager(),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn: 'arn:unknown:channel/xxx' });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 404);
  assert.ok(res.body.error, 'expected error field');
}

async function testGetStream401NoToken() {
  console.log('  4. GetStream: 401 with no token');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockEmptyRoomManager(),
    transportManager: mockTransportManager(),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn, headers: {} }); // no auth header
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);
}

async function testGetStream200AdminToken() {
  console.log('  5. GetStream: 200 with valid admin token');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockEmptyRoomManager(),
    transportManager: mockTransportManager(),
    channelRouter: mockChannelRouter({ ownerNodeId: null }),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn, headers: ADMIN_HDR });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.arn, arn);
}

async function testGetStreamViewerCount() {
  console.log('  6. GetStream: viewerCount populated from ViewerTracker');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockRoomWithProducer(arn, 'prod-1', 'pid-1'),
    transportManager: mockTransportManager({ liveProducerIds: ['prod-1'] }),
    channelRouter: mockChannelRouter(),
    viewerTracker: mockViewerTracker(42),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.viewerCount, 42);
}

async function testGetStreamIvsEnvelope() {
  // VNL reads `response.stream?.viewerCount` per the IVS GetStream shape.
  // Ensure the response includes the `stream` envelope alongside the
  // back-compat top-level fields.
  console.log("  7. GetStream: includes IVS-shape `stream` envelope (VNL compat)");

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockRoomWithProducer(arn, 'prod-1', 'pid-1'),
    transportManager: mockTransportManager({ liveProducerIds: ['prod-1'] }),
    channelRouter: mockChannelRouter(),
    viewerTracker: mockViewerTracker(7),
  };
  const handler = getStream(deps);
  const req = makeReq({ arn });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  // Envelope present
  assert.ok(res.body.stream, 'response has stream envelope');
  assert.strictEqual(res.body.stream.arn, arn);
  assert.strictEqual(res.body.stream.state, 'LIVE');
  assert.strictEqual(res.body.stream.viewerCount, 7);
  assert.strictEqual(res.body.stream.channelArn, arn, 'channelArn inside envelope');
  // Back-compat top-level mirror still present
  assert.strictEqual(res.body.state, 'LIVE');
  assert.strictEqual(res.body.viewerCount, 7);
  assert.deepStrictEqual(res.body.channel, { arn });
}

async function testGetStreamPipedProducer() {
  console.log('  7. GetStream: piped producer counts as LIVE');

  const arn = TEST_ARN;
  const pipedProducers = new Map([['piped-prod-1', { roomId: arn, kind: 'video', participantId: 'remote-pid' }]]);
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockEmptyRoomManager(),
    transportManager: mockTransportManager(),
    meshPipeManager: { pipedProducers },
    channelRouter: mockChannelRouter({ ownerNodeId: 'node-1', claimedAt: '2026-06-11T09:00:00.000Z' }),
  };

  const handler = getStream(deps);
  const req = makeReq({ arn });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.state, 'LIVE');
}

// ── StopStream tests ──────────────────────────────────────────────────────────

async function testStopStreamSuccess() {
  console.log('  8. StopStream: 200 + stoppedAt on LIVE channel');

  const arn = TEST_ARN;
  let producerClosed = false;
  let leaveRoomCalled = false;
  let releaseCalled = false;

  const prod = { id: 'prod-1', closed: false, close() { producerClosed = true; this.closed = true; } };
  const producers = new Map([['prod-1', { kind: 'video' }]]);
  const participants = new Map([['pid-1', { producers }]]);
  const room = { participants };

  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: {
      getRoom(id) { return id === arn ? room : null; },
      async leaveRoom(pid) { leaveRoomCalled = true; participants.delete(pid); return true; },
    },
    transportManager: {
      getProducer(id) { return id === 'prod-1' ? prod : null; },
      transports: new Map(),
    },
    channelRouter: {
      async getOwnerNodeId() { return 'node-local'; },
      resolveRoute() { return { arn, ownerNodeId: 'node-local', claimedAt: '2026-06-11T08:00:00.000Z' }; },
      async release() { releaseCalled = true; },
    },
  };

  const handler = stopStream(deps);
  const req = makeReq({ arn, headers: ADMIN_HDR });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, `expected 200 got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.strictEqual(res.body.arn, arn);
  assert.ok(typeof res.body.stoppedAt === 'string', 'stoppedAt must be a string');
  assert.ok(!isNaN(new Date(res.body.stoppedAt).getTime()), 'stoppedAt must be valid ISO8601');
  assert.ok(producerClosed, 'producer must be closed');
  assert.ok(leaveRoomCalled, 'leaveRoom must be called');
  assert.ok(releaseCalled, 'channel ownership must be released');
}

async function testStopStream404UnknownArn() {
  console.log('  9. StopStream: 404 on unknown arn');

  const deps = {
    channelStore: mockChannelStore({ channels: {} }),
    roomManager: mockEmptyRoomManager(),
    transportManager: mockTransportManager(),
  };

  const handler = stopStream(deps);
  const req = makeReq({ arn: 'arn:unknown', headers: ADMIN_HDR });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 404);
  assert.ok(res.body.error);
}

async function testStopStream409AlreadyOffline() {
  console.log(' 10. StopStream: 409 when channel is already OFFLINE on this pod');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockEmptyRoomManager(), // no room = no active stream
    transportManager: mockTransportManager(),
    channelRouter: {
      async getOwnerNodeId() { return 'node-remote'; }, // owner exists
      resolveRoute() { return { arn, ownerNodeId: 'node-remote', claimedAt: null }; },
    },
  };

  const handler = stopStream(deps);
  const req = makeReq({ arn, headers: ADMIN_HDR });
  const res = makeRes();
  await handler(req, res);

  // Owner exists but no active producers on this pod → 409
  assert.strictEqual(res.statusCode, 409, `expected 409 got ${res.statusCode}: ${JSON.stringify(res.body)}`);
}

async function testStopStream401NoToken() {
  console.log(' 11. StopStream: 401 without admin token');

  const arn = TEST_ARN;
  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: mockEmptyRoomManager(),
    transportManager: mockTransportManager(),
  };

  const handler = stopStream(deps);
  const req = makeReq({ arn, headers: {} }); // no auth
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);
}

async function testStopStreamClosesAllProducers() {
  console.log(' 12. StopStream: all producers closed and leaveRoom called per participant');

  const arn = TEST_ARN;
  const closedIds = [];
  const leftIds = [];

  const prod1 = { id: 'p1', closed: false, close() { closedIds.push(this.id); this.closed = true; } };
  const prod2 = { id: 'p2', closed: false, close() { closedIds.push(this.id); this.closed = true; } };

  const participants = new Map([
    ['pid-A', { producers: new Map([['p1', { kind: 'video' }]]) }],
    ['pid-B', { producers: new Map([['p2', { kind: 'audio' }]]) }],
  ]);
  const room = { participants };

  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager: {
      getRoom(id) { return id === arn ? room : null; },
      async leaveRoom(pid) { leftIds.push(pid); participants.delete(pid); return true; },
    },
    transportManager: {
      getProducer(id) { return [prod1, prod2].find((p) => p.id === id) || null; },
      transports: new Map(),
    },
    channelRouter: {
      async getOwnerNodeId() { return 'node-local'; },
      resolveRoute() { return { arn, ownerNodeId: 'node-local', claimedAt: '2026-06-11T08:00:00.000Z' }; },
      async release() {},
    },
  };

  const handler = stopStream(deps);
  const req = makeReq({ arn, headers: ADMIN_HDR });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.ok(closedIds.includes('p1'), 'producer p1 must be closed');
  assert.ok(closedIds.includes('p2'), 'producer p2 must be closed');
  assert.strictEqual(leftIds.length, 2, 'both participants must be evicted via leaveRoom');
}

async function testStopStreamSharedParticipantId() {
  console.log(' 13. StopStream: participant id shared with another channel leaves this channel only');

  const RoomManager = require('../../../src/managers/RoomManager');
  const arn = TEST_ARN;
  const other = 'arn:aws:ivs:us-east-1:123456789012:channel/otherchan';
  const roomManager = new RoomManager();
  await roomManager.createRoom({ roomId: arn });
  await roomManager.createRoom({ roomId: other });
  await roomManager.joinRoom(arn, 'host');
  await roomManager.joinRoom(other, 'host');
  await roomManager.joinRoom(other, 'viewer'); // keeps the other room open
  const prod = { id: 'host-video', closed: false, close() { this.closed = true; } };
  const hostHere = roomManager.getParticipant(arn, 'host');
  if (!hostHere.producers) hostHere.producers = new Map();
  hostHere.producers.set(prod.id, { kind: 'video' });

  const deps = {
    channelStore: mockChannelStore({ channels: { [arn]: { arn } } }),
    roomManager,
    transportManager: { getProducer(id) { return id === prod.id ? prod : null; }, transports: new Map() },
    channelRouter: {
      async getOwnerNodeId() { return 'node-local'; },
      resolveRoute() { return { arn, ownerNodeId: 'node-local', claimedAt: null }; },
      async release() {},
    },
  };

  const res = makeRes();
  await stopStream(deps)(makeReq({ arn, headers: ADMIN_HDR }), res);

  assert.strictEqual(res.statusCode, 200, `expected 200 got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.ok(!roomManager.getParticipant(arn, 'host'), 'host must leave the stopped channel');
  assert.ok(roomManager.getParticipant(other, 'host'), 'host must stay in the other channel');
}

// ── Runner ────────────────────────────────────────────────────────────────────

async function run() {
  console.log('\nRunning GetStream + StopStream (stream-actions) tests...');

  await testGetStreamLive();
  await testGetStreamOffline();
  await testGetStream404();
  await testGetStream401NoToken();
  await testGetStream200AdminToken();
  await testGetStreamViewerCount();
  await testGetStreamIvsEnvelope();
  await testGetStreamPipedProducer();
  await testStopStreamSuccess();
  await testStopStream404UnknownArn();
  await testStopStream409AlreadyOffline();
  await testStopStream401NoToken();
  await testStopStreamClosesAllProducers();
  await testStopStreamSharedParticipantId();

  console.log('All stream-actions tests passed (14 tests)\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
