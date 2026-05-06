/**
 * Integration tests for POST /api/channels/:arn/whep (hub#348).
 *
 * Validates:
 *   1. Happy path: valid recvonly SDP → 201 with sendonly SDP answer + Location
 *   2. Channel not found: 404 when ARN doesn't exist in channelStore
 *   3. No producers available: 409 when channel exists but no producers to consume
 *   4. Drain guard: 503 with Retry-After when lifecycle.isDraining()
 *   5. Invalid SDP: 415 when body malformed or empty
 *   6. Consumer creation: verify transportManager.createConsumer called
 *   7. Producer lookup: finds producers in room and piped producers
 *   8. Auth conditional: based on WHEP_REQUIRE_AUTH flag
 */

const assert = require('assert');

// Minimal valid SDP offer (recvonly, audio + video)
const VALID_RECVONLY_SDP = `v=0
o=- 9876543210 9876543210 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS
a=ice-ufrag:viewer123
a=ice-pwd:viewerpassword1234567890
a=fingerprint:sha-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=recvonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:1
a=recvonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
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

function mockChannelStore({ channels = [] } = {}) {
  const map = new Map(channels.map(ch => [ch.arn, ch]));
  return {
    async get(arn) { return map.get(arn) || null; },
    async resolveByKey(key) {
      for (const ch of map.values()) {
        if (ch.streamKey === key) return ch;
      }
      return null;
    },
  };
}

function mockRoomManager({ rooms = [] } = {}) {
  const map = new Map(rooms.map(r => [r.roomId, r]));
  return {
    getRoom(roomId) { return map.get(roomId) || null; },
  };
}

function mockTransportManager({ canConsumeResult = true } = {}) {
  const transports = new Map();
  const consumers = new Map();
  let transportIdCounter = 3000;
  let consumerIdCounter = 4000;
  return {
    async createConsumerTransport({ roomId, participantId }) {
      const id = `transport-${transportIdCounter++}`;
      const t = {
        id,
        roomId,
        participantId,
        connected: false,
        iceParameters: { usernameFragment: 'whep', password: 'whep1234567890' },
        iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 20000, type: 'host' }],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'DD:EE:FF' }] },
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
    canConsume(transportId, { producerId, rtpCapabilities }) {
      return canConsumeResult;
    },
    async createConsumer(transportId, { producerId, rtpCapabilities, paused }) {
      const id = `consumer-${consumerIdCounter++}`;
      const consumer = {
        id,
        transportId,
        producerId,
        kind: producerId.includes('audio') ? 'audio' : 'video',
        rtpParameters: {
          mid: String(consumers.size),
          codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
          headerExtensions: [],
          encodings: [{ ssrc: 5000 + consumers.size }],
          rtcp: { cname: 'whep-consumer', reducedSize: true },
        },
        paused,
      };
      consumers.set(id, { consumer });
      return { consumer };
    },
    _transports: transports,
    _consumers: consumers,
  };
}

function mockRouter() {
  return {
    rtpCapabilities: {
      codecs: [
        { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
        { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
      ],
      headerExtensions: [],
    },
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
  const arn = 'arn:local:channel:test/viewer-channel';
  const channelStore = mockChannelStore({
    channels: [{ arn, streamKey: 'viewer-key' }]
  });

  // Create a room with existing producers
  const room = {
    roomId: arn,
    participants: new Map([
      ['publisher-1', {
        id: 'publisher-1',
        producers: new Map([
          ['producer-audio-1', { id: 'producer-audio-1', kind: 'audio' }],
          ['producer-video-1', { id: 'producer-video-1', kind: 'video' }],
        ]),
      }],
    ]),
  };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  // Mock flags to disable auth requirement
  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({
      channelStore,
      roomManager,
      transportManager,
      router,
    });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    let authPassed = false;
    const next = () => { authPassed = true; };
    await authMiddleware(req, res, next);
    assert.strictEqual(authPassed, true, 'auth should pass when WHEP_REQUIRE_AUTH is false');

    await handler(req, res);

    // Verify response
    assert.strictEqual(res.statusCode, 201, 'should return 201 Created');
    assert.strictEqual(res.headers['Content-Type'], 'application/sdp', 'should return SDP answer');
    assert.ok(res.headers.Location, 'should include Location header');
    assert.ok(res.headers.Location.includes(encodeURIComponent(arn)), 'Location should reference channel ARN');
    assert.ok(typeof res.body === 'string' && res.body.includes('v=0'), 'body should be SDP');
    assert.ok(res.body.includes('a=sendonly'), 'answer should have sendonly direction (WHEP sends to viewer)');
    assert.ok(!res.body.includes('a=recvonly'), 'answer should NOT have recvonly');

    // Verify transport created and connected
    const transports = Array.from(transportManager._transports.values());
    assert.strictEqual(transports.length, 1, 'one consumer transport should be created');
    assert.strictEqual(transports[0].connected, true, 'transport should be connected');

    // Verify consumers created (audio + video)
    const consumers = Array.from(transportManager._consumers.values());
    assert.ok(consumers.length >= 2, 'at least 2 consumers (audio + video) should be created');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testChannelNotFound() {
  const channelStore = mockChannelStore({ channels: [] }); // empty
  const roomManager = mockRoomManager();
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({
      channelStore,
      roomManager,
      transportManager,
      router,
    });

    const req = makeReq({
      params: { arn: encodeURIComponent('arn:nonexistent') },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    const next = () => {};
    await authMiddleware(req, res, next);
    await handler(req, res);

    assert.strictEqual(res.statusCode, 404, 'should return 404 Not Found');
    assert.ok(typeof res.body === 'string' && res.body.includes('channel not found'), 'error message should mention channel not found');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testNoProducersAvailable() {
  const arn = 'arn:local:channel:test/empty-channel';
  const channelStore = mockChannelStore({
    channels: [{ arn, streamKey: 'empty-key' }]
  });

  // Room exists but has no producers
  const room = {
    roomId: arn,
    participants: new Map(),
  };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({
      channelStore,
      roomManager,
      transportManager,
      router,
    });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    const next = () => {};
    await authMiddleware(req, res, next);
    await handler(req, res);

    assert.strictEqual(res.statusCode, 409, 'should return 409 Conflict when no producers');
    assert.ok(typeof res.body === 'string' && res.body.includes('no producers available'), 'error message should mention no producers');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testDrainGuard() {
  const lifecycle = require('../src/cluster/lifecycle');
  const originalIsDraining = lifecycle.isDraining;

  try {
    lifecycle.isDraining = () => true;

    const arn = 'arn:test';
    const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'key' }] });
    const flags = require('../src/config/flags');
    const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
    flags.WHEP_REQUIRE_AUTH = false;

    try {
      const whepHandler = require('../src/api/channels/whep')({ channelStore });
      const [authMiddleware, handler] = whepHandler;

      const req = makeReq({
        params: { arn: encodeURIComponent(arn) },
        body: VALID_RECVONLY_SDP,
      });
      const res = makeRes();

      const next = () => {};
      await authMiddleware(req, res, next);
      await handler(req, res);

      assert.strictEqual(res.statusCode, 503, 'should return 503 during drain');
      assert.strictEqual(res.headers['Retry-After'], '5', 'should include Retry-After header');
      assert.ok(typeof res.body === 'string' && res.body.includes('draining'), 'body should mention draining');
    } finally {
      flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
    }
  } finally {
    lifecycle.isDraining = originalIsDraining;
  }
}

async function testInvalidSdpReturns415() {
  const arn = 'arn:test';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'key' }] });
  const roomManager = mockRoomManager();
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({
      channelStore,
      roomManager,
      transportManager,
      router,
    });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: 'this is not valid sdp',
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    const next = () => {};
    await authMiddleware(req, res, next);
    await handler(req, res);

    assert.strictEqual(res.statusCode, 415, 'should return 415 for invalid SDP');
    assert.ok(typeof res.body === 'string' && res.body.includes('application/sdp'), 'error message should mention SDP');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testEmptySdpReturns415() {
  const arn = 'arn:test';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'key' }] });
  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({ channelStore });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: '',
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    const next = () => {};
    await authMiddleware(req, res, next);
    await handler(req, res);

    assert.strictEqual(res.statusCode, 415, 'should return 415 for empty body');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testPipedProducerLookup() {
  const arn = 'arn:local:channel:test/piped-channel';
  const channelStore = mockChannelStore({
    channels: [{ arn, streamKey: 'piped-key' }]
  });

  // Room has no local producers, but meshPipeManager has piped ones
  const room = {
    roomId: arn,
    participants: new Map(),
  };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const meshPipeManager = {
    pipedProducers: new Map([
      ['piped-audio-1', { roomId: arn, kind: 'audio', nodeId: 'node-2' }],
      ['piped-video-1', { roomId: arn, kind: 'video', nodeId: 'node-2' }],
    ]),
  };

  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({
      channelStore,
      roomManager,
      transportManager,
      router,
      meshPipeManager,
    });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    const next = () => {};
    await authMiddleware(req, res, next);
    await handler(req, res);

    assert.strictEqual(res.statusCode, 201, 'should succeed with piped producers');
    assert.ok(res.body.includes('a=sendonly'), 'answer should include sendonly');

    // Verify consumers created for piped producers
    const consumers = Array.from(transportManager._consumers.values());
    assert.ok(consumers.length >= 2, 'consumers should be created for piped producers');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testLocationHeaderFormat() {
  const arn = 'arn:local:channel:test/location-test';
  const channelStore = mockChannelStore({
    channels: [{ arn, streamKey: 'loc-key' }]
  });

  const room = {
    roomId: arn,
    participants: new Map([
      ['pub', {
        id: 'pub',
        producers: new Map([
          ['p-audio', { id: 'p-audio', kind: 'audio' }],
        ]),
      }],
    ]),
  };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const whepHandler = require('../src/api/channels/whep')({
      channelStore,
      roomManager,
      transportManager,
      router,
    });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();

    const [authMiddleware, handler] = whepHandler;
    const next = () => {};
    await authMiddleware(req, res, next);
    await handler(req, res);

    assert.strictEqual(res.statusCode, 201);
    assert.ok(res.headers.Location, 'Location header should be present');
    assert.ok(res.headers.Location.startsWith('/api/channels/'), 'Location should be a path');
    assert.ok(res.headers.Location.includes('whep'), 'Location should include whep path segment');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function main() {
  console.log('\n=== WHEP endpoint integration tests (hub#348) ===');
  const results = [];
  results.push(await runTest('happy path: valid recvonly SDP → 201 with sendonly answer', testHappyPath));
  results.push(await runTest('channel not found: 404', testChannelNotFound));
  results.push(await runTest('no producers available: 409', testNoProducersAvailable));
  results.push(await runTest('drain guard: 503 when draining', testDrainGuard));
  results.push(await runTest('invalid SDP returns 415', testInvalidSdpReturns415));
  results.push(await runTest('empty body returns 415', testEmptySdpReturns415));
  results.push(await runTest('piped producer lookup via meshPipeManager', testPipedProducerLookup));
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
