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
  return { method, headers, body, params, query };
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

function mockTransportManager({ canConsumeResult = true, withObserver = false } = {}) {
  const transports = new Map();
  const consumers = new Map();
  let transportIdCounter = 3000;
  let consumerIdCounter = 4000;
  return {
    async createConsumerTransport({ roomId, participantId }) {
      const id = `transport-${transportIdCounter++}`;
      // EventEmitter-shaped observer so whep.js can subscribe to
      // dtlsstatechange — used by the dtls=connected → PLI test below.
      // Off by default to keep legacy tests unchanged.
      let observer = null;
      let transportObj = null;
      if (withObserver) {
        const handlers = { dtlsstatechange: [], close: [] };
        observer = {
          on: (ev, fn) => { (handlers[ev] || (handlers[ev] = [])).push(fn); },
          once: (ev, fn) => { (handlers[ev] || (handlers[ev] = [])).push(fn); },
          emit: (ev, ...args) => { for (const h of (handlers[ev] || [])) h(...args); },
        };
        transportObj = { observer, dtlsState: 'new', close: () => {} };
      }
      const t = {
        id,
        roomId,
        participantId,
        connected: false,
        iceParameters: { usernameFragment: 'whep', password: 'whep1234567890' },
        iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 20000, type: 'host' }],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'DD:EE:FF' }] },
        transport: transportObj,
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
        // requestKeyFrame counter — assertions in the dtls=connected test
        // read this to verify the PLI fires on state transition.
        _pliCount: 0,
        requestKeyFrame() { this._pliCount += 1; },
      };
      consumers.set(id, { consumer });
      return { consumer };
    },
    // Production code reads `transportManager.transports` directly (e.g.
    // whep.js:378 stashes the WHEP ETag on the entry, cleanupSession deletes
    // the entry on transport-close). The underscore-prefixed aliases below
    // are kept so legacy test bodies still resolve.
    transports,
    consumers,
    _transports: transports,
    _consumers: consumers,
    // findProducerOfKind in whep.js calls these for the liveness +
    // DTLS-state checks. The mock doesn't track producer→transport, so
    // return a fake transport with dtlsState='connected' to let the
    // happy-path tests through. Tests that want a specific liveness/DTLS
    // shape can override these on the returned mock.
    getProducer: (producerId) => ({ id: producerId, closed: false }),
    getTransportForProducer: () => ({ transport: { dtlsState: 'connected' } }),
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

// ── New tests: participantId filter + DTLS-connecting acceptance ──────────

async function testParticipantIdFilterPicksRightPublisher() {
  // Two publishers in the same channel. ?participantId=B should select B's
  // producer, not A's.
  const arn = 'arn:local:channel:test/multi-pub';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });

  const partA = { participantId: 'pub-a', producers: new Map([['prod-a-video', { id: 'prod-a-video', kind: 'video' }]]) };
  const partB = { participantId: 'pub-b', producers: new Map([['prod-b-video', { id: 'prod-b-video', kind: 'video' }]]) };
  const room = { roomId: arn, participants: new Map([['pub-a', partA], ['pub-b', partB]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });

    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      query: { participantId: 'pub-b' },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);

    assert.strictEqual(res.statusCode, 201);
    const consumers = Array.from(transportManager._consumers.values());
    const videoConsumer = consumers.find((c) => c.consumer.kind === 'video');
    assert.ok(videoConsumer, 'a video consumer should be created');
    assert.strictEqual(videoConsumer.consumer.producerId, 'prod-b-video',
      'consumer must bind to pub-b\'s producer, not pub-a\'s');
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testNoParticipantIdReturnsFirstAvailable() {
  // Without ?participantId=, the request returns whichever publisher's
  // producer iterates first — legacy single-publisher channel behavior.
  const arn = 'arn:local:channel:test/single-pub';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const part = { participantId: 'only', producers: new Map([['only-video', { id: 'only-video', kind: 'video' }]]) };
  const room = { roomId: arn, participants: new Map([['only', part]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });
    const req = makeReq({ params: { arn: encodeURIComponent(arn) }, body: VALID_RECVONLY_SDP });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201);
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testParticipantIdMismatchReturns409() {
  // ?participantId=X but no publisher matches X → 409 (not "first available"
  // — that would silently consume the wrong stream).
  const arn = 'arn:local:channel:test/mismatch';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const part = { participantId: 'pub-a', producers: new Map([['pa-video', { id: 'pa-video', kind: 'video' }]]) };
  const room = { roomId: arn, participants: new Map([['pub-a', part]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });
    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      query: { participantId: 'nobody-by-that-name' },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 409, 'mismatched participantId must return 409, not silent fallback');
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testDtlsConnectingProducerIsAcceptable() {
  // A producer whose underlying transport is mid-DTLS (state='connecting')
  // must still be selectable. Previously the function only accepted
  // 'connected' which created a race where freshly-WHIP'd producers were
  // invisible to immediate WHEPs.
  const arn = 'arn:local:channel:test/dtls-race';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const part = { participantId: 'p', producers: new Map([['p-video', { id: 'p-video', kind: 'video' }]]) };
  const room = { roomId: arn, participants: new Map([['p', part]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  // Override the mock to return a transport whose DTLS is still negotiating.
  transportManager.getTransportForProducer = () => ({ transport: { dtlsState: 'connecting' } });
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });
    const req = makeReq({ params: { arn: encodeURIComponent(arn) }, body: VALID_RECVONLY_SDP });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201,
      'producer with dtlsState=connecting must be selectable (mediasoup consume() waits for DTLS internally)');
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testDtlsNewProducerIsRejected() {
  // dtlsState='new' = no DTLS attempt yet. Producer will never deliver
  // media. Must skip.
  const arn = 'arn:local:channel:test/dtls-new';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const part = { participantId: 'p', producers: new Map([['p-video', { id: 'p-video', kind: 'video' }]]) };
  const room = { roomId: arn, participants: new Map([['p', part]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  transportManager.getTransportForProducer = () => ({ transport: { dtlsState: 'new' } });
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });
    const req = makeReq({ params: { arn: encodeURIComponent(arn) }, body: VALID_RECVONLY_SDP });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 409, 'producer stuck in dtls=new must be skipped → 409');
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testScreenShareParticipantRouting() {
  // hub#1073: Screen-share publishers convention `${basePid}:screen` MUST
  // be routable as a distinct participant from their base camera publisher.
  // Tab 0 publishes camera as `hank` and screen-share as `hank:screen` via
  // a separate WHIP. Tab 1 WHEPs with `?participantId=hank:screen` and
  // must receive ONLY the screen producer, not the camera. Asserts the
  // SFU-side invariant that gateway/useLVSHangout's parallel-WHEP path
  // depends on.
  const arn = 'arn:local:channel:test/screen-share-routing';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });

  const cameraPart = {
    participantId: 'hank',
    producers: new Map([['hank-cam-video', { id: 'hank-cam-video', kind: 'video' }]]),
  };
  const screenPart = {
    participantId: 'hank:screen',
    producers: new Map([['hank-screen-video', { id: 'hank-screen-video', kind: 'video' }]]),
  };
  const room = { roomId: arn, participants: new Map([['hank', cameraPart], ['hank:screen', screenPart]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });

    // Case 1: explicit ?participantId=hank:screen routes to screen producer.
    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      query: { participantId: 'hank:screen' },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201, 'WHEP for hank:screen must succeed');
    const consumers = Array.from(transportManager.consumers.values()).map((c) => c.consumer);
    const videoConsumer = consumers.find((c) => c.kind === 'video');
    assert.strictEqual(
      videoConsumer.producerId,
      'hank-screen-video',
      `consumer must bind to hank:screen's producer, got ${videoConsumer.producerId}`
    );
    // Case 2: msid must preserve the literal `:` in the answer body so the
    // subscriber's onTrack can route screen tracks to the right tile.
    assert.ok(
      typeof res.body === 'string' && res.body.includes('a=msid:hank:screen'),
      'answer SDP must include `a=msid:hank:screen` (colon preserved)'
    );
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testExcludeParticipantIdSkipsScreenShareSubPid() {
  // hub#1073: When the requester is `hank` (their own camera), excluding
  // `hank` MUST also skip `hank:screen` — otherwise hank's WHEP would be
  // handed back their own screen-share producer, mediasoup canConsume()
  // refuses, m-line drops, and the WHEP eventually 409s with zero useful
  // remote tracks.
  const arn = 'arn:local:channel:test/exclude-screen-subpid';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const ownerCamera = {
    participantId: 'hank',
    producers: new Map([['hank-cam-video', { id: 'hank-cam-video', kind: 'video' }]]),
  };
  const ownerScreen = {
    participantId: 'hank:screen',
    producers: new Map([['hank-screen-video', { id: 'hank-screen-video', kind: 'video' }]]),
  };
  const peer = {
    participantId: 'carol',
    producers: new Map([['carol-video', { id: 'carol-video', kind: 'video' }]]),
  };
  const room = {
    roomId: arn,
    participants: new Map([['hank', ownerCamera], ['hank:screen', ownerScreen], ['carol', peer]]),
  };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });
    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      query: { excludeParticipantId: 'hank' },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201, 'WHEP must succeed (carol\'s producer remains)');
    const consumers = Array.from(transportManager.consumers.values()).map((c) => c.consumer);
    const videoConsumer = consumers.find((c) => c.kind === 'video');
    assert.strictEqual(
      videoConsumer.producerId,
      'carol-video',
      `WHEP with excludeParticipantId=hank must skip both hank's camera AND hank:screen; got ${videoConsumer.producerId}`
    );
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
  }
}

async function testDtlsConnectedFiresPliKeyframe() {
  // hub#1072: PLI on dtls=connected. The legacy 500/1500/3000ms timers
  // miss when DTLS takes >3s (busy cluster, MTU probe retry); a state-
  // change-triggered PLI bounds the worst case to "the moment the
  // consumer transport becomes deliverable."
  const arn = 'arn:local:channel:test/dtls-connected-pli';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const part = { participantId: 'p', producers: new Map([['p-video', { id: 'p-video', kind: 'video' }]]) };
  const room = { roomId: arn, participants: new Map([['p', part]]) };
  const roomManager = mockRoomManager({ rooms: [room] });
  const transportManager = mockTransportManager({ withObserver: true });
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const orig = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')({ channelStore, roomManager, transportManager, router });
    const req = makeReq({ params: { arn: encodeURIComponent(arn) }, body: VALID_RECVONLY_SDP });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201, 'WHEP must succeed for the dtls-connected test');
    const videoConsumers = Array.from(transportManager.consumers.values())
      .map(c => c.consumer)
      .filter(c => c.kind === 'video');
    assert.ok(videoConsumers.length >= 1, 'expected at least 1 video consumer');
    const pliBefore = videoConsumers.reduce((acc, c) => acc + c._pliCount, 0);
    // Simulate the transport reaching dtls='connected' AFTER the answer is
    // returned. The handler installed an observer.on('dtlsstatechange') —
    // emit and verify the PLI cascade.
    const transportInfos = Array.from(transportManager.transports.values());
    const tInfo = transportInfos[transportInfos.length - 1];
    assert.ok(tInfo && tInfo.transport && tInfo.transport.observer, 'expected mock observer');
    tInfo.transport.observer.emit('dtlsstatechange', 'connected');
    const pliAfter = videoConsumers.reduce((acc, c) => acc + c._pliCount, 0);
    assert.ok(
      pliAfter > pliBefore,
      `expected requestKeyFrame() to fire on dtls='connected' (before=${pliBefore}, after=${pliAfter})`
    );
    // dtls='closed' must NOT also fire PLI — early return after cleanup.
    tInfo.transport.observer.emit('dtlsstatechange', 'closed');
    const pliAfterClosed = videoConsumers.reduce((acc, c) => acc + c._pliCount, 0);
    assert.strictEqual(pliAfterClosed, pliAfter, 'dtls=closed must not trigger PLI');
  } finally {
    flags.WHEP_REQUIRE_AUTH = orig;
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
  results.push(await runTest('?participantId=X picks right publisher (multi-pub Stage)', testParticipantIdFilterPicksRightPublisher));
  results.push(await runTest('no ?participantId= returns first available (legacy single-pub)', testNoParticipantIdReturnsFirstAvailable));
  results.push(await runTest('?participantId=X with no match returns 409 (no silent fallback)', testParticipantIdMismatchReturns409));
  results.push(await runTest('producer with dtls=connecting is selectable (race-window fix)', testDtlsConnectingProducerIsAcceptable));
  results.push(await runTest('producer stuck in dtls=new is skipped', testDtlsNewProducerIsRejected));
  results.push(await runTest('dtls=connected fires PLI keyframe (hub#1072)', testDtlsConnectedFiresPliKeyframe));
  results.push(await runTest('?participantId=hank:screen routes to screen producer (hub#1073)', testScreenShareParticipantRouting));
  results.push(await runTest('?excludeParticipantId=hank skips hank:screen sub-pid (hub#1073)', testExcludeParticipantIdSkipsScreenShareSubPid));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
