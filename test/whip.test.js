/**
 * Integration tests for POST /api/channels/:arn/whip (hub#346).
 *
 * Validates:
 *   1. Happy path: valid SDP offer → 201 with SDP answer + Location header
 *   2. Auth: reject without valid Bearer token (streamKey or JWT with publisher role)
 *   3. Drain guard: 503 with Retry-After when lifecycle.isDraining()
 *   4. Invalid SDP: 415 when body is not application/sdp or malformed
 *   5. Producer fan-out: verify streamEventsHub emits producer.added
 *   6. Recording trigger: verify recordingManager.startRecording called
 *   7. Webhook dispatch: verify webhookDispatcher emits stream.started
 *   8. Transport creation and connection via transportManager
 *   9. Participant registration in room
 */

const assert = require('assert');

// Minimal valid SDP offer (audio + video, BUNDLE, DTLS-SRTP)
const VALID_SDP_OFFER = `v=0
o=- 1234567890 1234567890 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS stream
a=ice-ufrag:test1234
a=ice-pwd:testpassword1234567890
a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=ssrc:1001 cname:test-audio
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=ssrc:2001 cname:test-video
`;

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ method = 'POST', headers = {}, body = '', params = {}, query = {} } = {}) {
  return { method, headers, body, params, query, ip: '127.0.0.1' };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    set(k, v) { this.headers[k] = v; return this; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(code) { this.statusCode = code; return this; },
    send(b) { this.body = b; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

function mockChannelStore({ channelExists = true, arn = 'arn:local:channel:test/my-channel', streamKey = 'valid-stream-key' } = {}) {
  return {
    async channelExistsByArn(a) { return a === arn && channelExists; },
    async getChannelByArn(a) {
      if (!channelExists || a !== arn) return null;
      return { arn, streamKey };
    },
    async resolveByKey(key) {
      if (key === streamKey && channelExists) return { arn, streamKey };
      return null;
    },
  };
}

function mockRoomManager({ existingRoom = null } = {}) {
  const rooms = new Map();
  if (existingRoom) rooms.set(existingRoom.roomId, existingRoom);
  return {
    getRoom(roomId) { return rooms.get(roomId) || null; },
    async createRoom({ roomId }) {
      const room = {
        roomId,
        participants: new Map(),
        producers: new Map(),
      };
      rooms.set(roomId, room);
      return room;
    },
    async addProducerToParticipant(roomId, participantId, producerId, { kind }) {
      const room = rooms.get(roomId);
      if (!room) throw new Error('room not found');
      const p = room.participants.get(participantId);
      if (p) p.producers.set(producerId, { id: producerId, kind });
    },
    _rooms: rooms,
  };
}

function mockTransportManager() {
  const transports = new Map();
  const producers = new Map();
  let transportIdCounter = 1000;
  let producerIdCounter = 2000;
  return {
    async createProducerTransport({ roomId, participantId }) {
      const id = `transport-${transportIdCounter++}`;
      const t = {
        id,
        roomId,
        participantId,
        connected: false,
        iceParameters: { usernameFragment: 'test', password: 'test1234567890' },
        iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 10000, type: 'host' }],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB:CC' }] },
      };
      transports.set(id, t);
      return t;
    },
    async connectTransport(transportId, dtlsParameters) {
      const t = transports.get(transportId);
      if (!t) throw new Error('transport not found');
      t.connected = true;
      t.dtlsParameters = dtlsParameters;
    },
    async createProducer(transportId, { kind, rtpParameters }) {
      const id = `producer-${producerIdCounter++}`;
      const p = {
        id,
        transportId,
        kind,
        rtpParameters,
        observer: { once: () => {} }, // no-op observer
      };
      producers.set(id, p);
      return p;
    },
    getProducer(id) { return producers.get(id) || null; },
    getTransportCount() { return transports.size; },
    _transports: transports,
    _producers: producers,
  };
}

function mockStreamEventsHub() {
  const events = [];
  return {
    emit(arn, eventType, payload) {
      events.push({ arn, eventType, payload });
    },
    _events: events,
  };
}

function mockRecordingManager() {
  const calls = [];
  return {
    async startRecording(arn) {
      calls.push({ method: 'startRecording', arn });
    },
    _calls: calls,
  };
}

function mockThumbnailManager() {
  const calls = [];
  return {
    async ensureChannel(arn) {
      calls.push({ method: 'ensureChannel', arn });
    },
    _calls: calls,
  };
}

function mockWebhookDispatcher() {
  const events = [];
  return {
    async emit(arn, eventType, payload) {
      events.push({ arn, eventType, payload });
    },
    _events: events,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function testHappyPath() {
  const arn = 'arn:local:channel:test/my-channel';
  const channelStore = mockChannelStore({ arn });
  const roomManager = mockRoomManager();
  const transportManager = mockTransportManager();
  const streamEventsHub = mockStreamEventsHub();
  const recordingManager = mockRecordingManager();
  const thumbnailManager = mockThumbnailManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const whipHandler = require('../src/api/channels/whip')({
    channelStore,
    roomManager,
    transportManager,
    streamEventsHub,
    recordingManager,
    thumbnailManager,
    webhookDispatcher,
  });

  const req = makeReq({
    params: { arn: encodeURIComponent(arn) },
    headers: { authorization: 'Bearer valid-stream-key' },
    body: VALID_SDP_OFFER,
    query: {},
  });
  const res = makeRes();

  // whipHandler returns [auth, handler] array
  const [authMiddleware, handler] = whipHandler;

  // Run auth middleware first
  let authPassed = false;
  const next = () => { authPassed = true; };
  await authMiddleware(req, res, next);
  assert.strictEqual(authPassed, true, 'auth should pass with valid streamKey');

  // Run handler
  await handler(req, res);

  // Verify response
  assert.strictEqual(res.statusCode, 201, 'should return 201 Created');
  assert.strictEqual(res.headers['Content-Type'], 'application/sdp', 'should return SDP answer');
  assert.ok(res.headers.Location, 'should include Location header');
  assert.ok(res.headers.Location.includes(encodeURIComponent(arn)), 'Location should reference encoded channel ARN');
  assert.ok(typeof res.body === 'string' && res.body.includes('v=0'), 'body should be SDP');

  // Verify room created and participant added
  const room = roomManager._rooms.get(arn);
  assert.ok(room, 'room should be created');
  assert.ok(room.participants.size > 0, 'participant should be added');

  // Verify transport created and connected
  const transports = Array.from(transportManager._transports.values());
  assert.strictEqual(transports.length, 1, 'one transport should be created');
  assert.strictEqual(transports[0].connected, true, 'transport should be connected');

  // Verify producers created (audio + video)
  const producers = Array.from(transportManager._producers.values());
  assert.ok(producers.length >= 2, 'at least 2 producers (audio + video) should be created');

  // Verify streamEventsHub emits producer.added
  const producerAddedEvents = streamEventsHub._events.filter(e => e.eventType === 'producer.added');
  assert.ok(producerAddedEvents.length >= 2, 'producer.added events should be emitted');

  // Verify recordingManager.startRecording called
  assert.ok(recordingManager._calls.some(c => c.method === 'startRecording'), 'startRecording should be called');

  // Verify thumbnailManager.ensureChannel called (for video producer)
  assert.ok(thumbnailManager._calls.some(c => c.method === 'ensureChannel'), 'ensureChannel should be called');

  // Verify webhookDispatcher emits stream.started
  const streamStartedEvents = webhookDispatcher._events.filter(e => e.eventType === 'stream.started');
  assert.ok(streamStartedEvents.length >= 2, 'stream.started events should be emitted');
}

async function testAuthRejectsMissingToken() {
  const channelStore = mockChannelStore();
  const whipHandler = require('../src/api/channels/whip')({ channelStore });
  const [authMiddleware] = whipHandler;

  const req = makeReq({
    params: { arn: encodeURIComponent('arn:test') },
    headers: {}, // no Authorization header
    body: VALID_SDP_OFFER,
  });
  const res = makeRes();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  await authMiddleware(req, res, next);

  assert.strictEqual(res.statusCode, 401, 'should return 401 Unauthorized');
  assert.strictEqual(nextCalled, false, 'next should not be called');
}

async function testAuthRejectsInvalidToken() {
  const arn = 'arn:test';
  const channelStore = mockChannelStore({ arn, streamKey: 'correct-key' });
  const whipHandler = require('../src/api/channels/whip')({ channelStore });
  const [authMiddleware] = whipHandler;

  const req = makeReq({
    params: { arn: encodeURIComponent(arn) },
    headers: { authorization: 'Bearer wrong-key' },
    body: VALID_SDP_OFFER,
  });
  const res = makeRes();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  await authMiddleware(req, res, next);

  assert.strictEqual(res.statusCode, 403, 'should return 403 for invalid token');
  assert.strictEqual(nextCalled, false, 'next should not be called');
}

async function testDrainGuard() {
  const lifecycle = require('../src/cluster/lifecycle');
  const originalIsDraining = lifecycle.isDraining;

  try {
    // Mock lifecycle.isDraining() to return true
    lifecycle.isDraining = () => true;

    const channelStore = mockChannelStore();
    const whipHandler = require('../src/api/channels/whip')({ channelStore });
    const [authMiddleware, handler] = whipHandler;

    const req = makeReq({
      params: { arn: encodeURIComponent('arn:test') },
      headers: { authorization: 'Bearer valid-stream-key' },
      body: VALID_SDP_OFFER,
    });
    const res = makeRes();

    // Skip auth for this test
    req.auth = { valid: true };

    await handler(req, res);

    assert.strictEqual(res.statusCode, 503, 'should return 503 Service Unavailable during drain');
    assert.strictEqual(res.headers['Retry-After'], '5', 'should include Retry-After header');
    assert.ok(typeof res.body === 'string' && res.body.includes('draining'), 'body should mention draining');
  } finally {
    lifecycle.isDraining = originalIsDraining;
  }
}

async function testInvalidSdpReturns415() {
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const transportManager = mockTransportManager();
  const whipHandler = require('../src/api/channels/whip')({
    channelStore,
    roomManager,
    transportManager,
  });
  const [authMiddleware, handler] = whipHandler;

  const req = makeReq({
    params: { arn: encodeURIComponent('arn:test') },
    headers: { authorization: 'Bearer valid-stream-key' },
    body: 'not valid sdp',
  });
  const res = makeRes();

  // Skip auth
  req.auth = { valid: true };

  await handler(req, res);

  assert.strictEqual(res.statusCode, 415, 'should return 415 Unsupported Media Type for invalid SDP');
  assert.ok(typeof res.body === 'string' && res.body.includes('application/sdp'), 'error message should mention SDP');
}

async function testEmptySdpReturns415() {
  const channelStore = mockChannelStore();
  const whipHandler = require('../src/api/channels/whip')({ channelStore });
  const [authMiddleware, handler] = whipHandler;

  const req = makeReq({
    params: { arn: encodeURIComponent('arn:test') },
    headers: { authorization: 'Bearer valid-stream-key' },
    body: '',
  });
  const res = makeRes();

  req.auth = { valid: true };
  await handler(req, res);

  assert.strictEqual(res.statusCode, 415, 'should return 415 for empty body');
}

async function testParticipantIdFromQuery() {
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const transportManager = mockTransportManager();
  const whipHandler = require('../src/api/channels/whip')({
    channelStore,
    roomManager,
    transportManager,
  });
  const [authMiddleware, handler] = whipHandler;

  const customParticipantId = 'custom-participant-123';
  const arn = 'arn:test';
  const req = makeReq({
    params: { arn },
    headers: { authorization: 'Bearer valid-stream-key' },
    body: VALID_SDP_OFFER,
    query: { participantId: customParticipantId },
  });
  const res = makeRes();

  req.auth = { valid: true };
  await handler(req, res);

  assert.strictEqual(res.statusCode, 201, 'should succeed');
  const room = roomManager._rooms.get(arn);
  assert.ok(room.participants.has(customParticipantId), 'should use participantId from query');
}

async function testLocationHeaderFormat() {
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const transportManager = mockTransportManager();
  const whipHandler = require('../src/api/channels/whip')({
    channelStore,
    roomManager,
    transportManager,
  });
  const [authMiddleware, handler] = whipHandler;

  const arn = 'arn:local:channel:test/special-chars/channel';
  const req = makeReq({
    params: { arn: encodeURIComponent(arn) },
    headers: { authorization: 'Bearer valid-stream-key' },
    body: VALID_SDP_OFFER,
  });
  const res = makeRes();

  req.auth = { valid: true };
  await handler(req, res);

  assert.strictEqual(res.statusCode, 201);
  assert.ok(res.headers.Location, 'Location header should be present');
  assert.ok(res.headers.Location.startsWith('/api/channels/'), 'Location should be a path');
  assert.ok(res.headers.Location.includes('whip'), 'Location should include whip path segment');
}

async function main() {
  console.log('\n=== WHIP endpoint integration tests (hub#346) ===');
  const results = [];
  results.push(await runTest('happy path: valid SDP → 201 with answer', testHappyPath));
  results.push(await runTest('auth: reject missing Bearer token', testAuthRejectsMissingToken));
  results.push(await runTest('auth: reject invalid token', testAuthRejectsInvalidToken));
  results.push(await runTest('drain guard: 503 when draining', testDrainGuard));
  results.push(await runTest('invalid SDP returns 415', testInvalidSdpReturns415));
  results.push(await runTest('empty body returns 415', testEmptySdpReturns415));
  results.push(await runTest('participantId from query parameter', testParticipantIdFromQuery));
  results.push(await runTest('Location header format', testLocationHeaderFormat));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
