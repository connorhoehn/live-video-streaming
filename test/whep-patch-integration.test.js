/**
 * Integration tests for the WHEP PATCH/DELETE flow.
 *
 * The unit tests in test/whep-patch.test.js exercise the handler in isolation
 * (seeded `transportManager.transports` entry, no POST). These tests wire
 * POST + PATCH through the SAME mocked `transportManager` so the entry the
 * PATCH handler reads is the entry the POST handler wrote — catching
 * regressions in:
 *
 *   - whep.js POST → ETag emission + entry.etag stash
 *   - the Location header → transportId extraction a real client would do
 *   - ETag rotation across restart
 *   - PATCH after teardown (DELETE simulated by removing from registry,
 *     since the DELETE handler is inlined in src/api/channels/index.js and
 *     not factory-extractable)
 *   - concurrent restart serialization via entry._patchLock
 *
 * Style mirrors test/whep-patch.test.js (plain node:assert + makeReq/makeRes
 * stubs, factory invoked directly, no supertest/jest).
 */

const assert = require('node:assert');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log('  ✓', name);
    passed++;
  } catch (e) {
    console.error('  ✗', name, '\n   ', e && e.stack ? e.stack : e);
    failed++;
  }
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

// Minimal valid SDP offer (recvonly, audio + video). Copied from whep.test.js
// so this file is self-contained.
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

const TRICKLE_CT = 'application/trickle-ice-sdpfrag';

const TRICKLE_FRAG = [
  'a=ice-options:trickle',
  'a=candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
  'a=candidate:2 1 UDP 2122252542 192.0.2.2 50001 typ host',
  '',
].join('\r\n');

const RESTART_FRAG = [
  'a=ice-options:trickle',
  'a=ice-ufrag:new-ufrag-xyz',
  'a=ice-pwd:new-pwd-1234567890abcdef',
  'a=candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
  '',
].join('\r\n');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ method = 'POST', headers = {}, body = '', params = {}, query = {} } = {}) {
  // Lower-case header copy for handlers that read req.headers['if-match'] etc.
  const lower = {};
  for (const k of Object.keys(headers)) lower[k.toLowerCase()] = headers[k];
  return {
    method,
    headers: { ...headers, ...lower },
    body,
    params,
    query,
    get(name) {
      if (!name) return undefined;
      return this.headers[name] !== undefined
        ? this.headers[name]
        : this.headers[name.toLowerCase()];
    },
  };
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
    end(b) { if (b !== undefined) this.body = b; return this; },
    getHeader(k) { return this.headers[k]; },
  };
  return res;
}

function mockChannelStore({ channels = [] } = {}) {
  const map = new Map(channels.map((ch) => [ch.arn, ch]));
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
  const map = new Map(rooms.map((r) => [r.roomId, r]));
  return {
    getRoom(roomId) { return map.get(roomId) || null; },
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

/**
 * Bridge mock: createConsumerTransport returns the `tInfo` shape whep.js POST
 * expects (id + iceParameters + iceCandidates + dtlsParameters for buildAnswer)
 * AND simultaneously seeds a richer `entry` in the public `transports` Map
 * with the `{transport, type:'consumer', etag, ...}` shape whep-patch.js
 * reads.
 *
 * The `entry.transport` exposes `restartIce()` so PATCH restart works without
 * a real mediasoup transport. Each restart returns a fresh ufrag/pwd pair so
 * tests can verify the response body and ETag rotation.
 */
function mockTransportManagerForIntegration() {
  const transports = new Map();
  const consumers = new Map();
  let transportIdCounter = 9000;
  let consumerIdCounter = 9500;
  let restartIceCallCount = 0;

  return {
    transports,                 // public registry (whep.js / whep-patch.js)
    _consumers: consumers,      // test-only introspection
    _restartIceCallCount: () => restartIceCallCount,

    async createConsumerTransport({ roomId, participantId }) {
      const id = `transport-${transportIdCounter++}`;
      let nextUfragSeq = 0;
      // The underlying "mediasoup transport" surrogate. restartIce() returns
      // a deterministic-ish but unique pair per call so tests can assert
      // sequencing.
      const transport = {
        id,
        iceParameters: { usernameFragment: 'whep-srv', password: 'srv1234567890' },
        async restartIce() {
          restartIceCallCount++;
          const seq = ++nextUfragSeq;
          return {
            usernameFragment: `restarted-ufrag-${id}-${seq}`,
            password: `restarted-pwd-${id}-${seq}-abcdef0123456789`,
          };
        },
        close() { /* no-op for test */ },
      };

      // tInfo: what whep.js POST receives — id + ICE/DTLS for buildAnswer.
      const tInfo = {
        id,
        roomId,
        participantId,
        connected: false,
        iceParameters: { usernameFragment: 'whep-srv', password: 'srv1234567890' },
        iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 20000, type: 'host' }],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'DD:EE:FF' }] },
        // tInfo.transport is optional; whep.js guards on its presence for
        // observer wiring. We expose it so observer wiring is skipped
        // gracefully (no observer object).
      };

      // Seed the registry entry — same id, richer shape for PATCH.
      const entry = {
        transport,
        type: 'consumer',
        roomId,
        participantId,
        createdAt: new Date(),
        etag: null, // POST handler will populate
      };
      transports.set(id, entry);

      return tInfo;
    },

    async connectTransport(transportId, dtlsParameters) {
      const entry = transports.get(transportId);
      if (!entry) throw new Error('transport not found');
      entry._dtlsParameters = dtlsParameters;
      entry.connected = true;
    },

    canConsume(transportId, { producerId, rtpCapabilities }) {
      return true;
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
        close() {},
        requestKeyFrame() {},
      };
      consumers.set(id, { consumer });
      return { consumer };
    },

    getProducer: (producerId) => ({ id: producerId, closed: false }),
    getTransportForProducer: () => ({ transport: { dtlsState: 'connected' } }),
  };
}

function buildPublicRoom(arn) {
  return {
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
}

// Drives the POST handler and returns { res, transportId, etag } for the
// subsequent PATCH/DELETE calls. arn must be the *raw* ARN; encoding is
// handled internally to match the wire flow.
async function postWhep({ arn, channelStore, transportManager, roomManager, router }) {
  const whep = require('../src/api/channels/whep')({
    channelStore,
    roomManager,
    transportManager,
    router,
  });
  const [authMw, handler] = whep;
  const req = makeReq({
    method: 'POST',
    params: { arn: encodeURIComponent(arn) },
    body: VALID_RECVONLY_SDP,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);
  assert.strictEqual(res.statusCode, 201, `POST should 201; got ${res.statusCode} body=${res.body}`);

  // Extract transportId from the Location header — wire-level parsing
  // a real WHEP client would do.
  const location = res.headers.Location;
  assert.ok(location, 'POST response must set Location header');
  assert.ok(location.includes(encodeURIComponent(arn)), 'Location should reference channel ARN');
  const transportId = location.split('/').pop();
  assert.ok(transportId && transportId.length > 0, 'Location must end with a transport id');

  const etag = res.headers.ETag;
  assert.ok(etag, 'POST response must set ETag header (WHEP §4.4.1)');

  return { res, transportId, etag };
}

function loadPatchHandler({ channelStore, transportManager }) {
  return require('../src/api/channels/whep-patch')({ channelStore, transportManager });
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testFullRoundTrip() {
  const arn = 'arn:local:channel:integration/round-trip';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const roomManager = mockRoomManager({ rooms: [buildPublicRoom(arn)] });
  const transportManager = mockTransportManagerForIntegration();
  const router = mockRouter();

  // 1. POST → 201 + Location + ETag
  const { transportId, etag: initialEtag } = await postWhep({
    arn, channelStore, transportManager, roomManager, router,
  });

  // Sanity: the entry the PATCH handler will read is the one POST seeded.
  const entry = transportManager.transports.get(transportId);
  assert.ok(entry, 'POST must register entry in transportManager.transports under tInfo.id');
  assert.strictEqual(entry.type, 'consumer', 'registry entry must be consumer-type');
  assert.strictEqual(entry.etag, initialEtag, 'entry.etag must equal the ETag header POST emitted');

  const [patchAuth, patchHandler] = loadPatchHandler({ channelStore, transportManager });

  // 2. PATCH (trickle, no If-Match) → 204
  {
    const req = makeReq({
      method: 'PATCH',
      headers: { 'Content-Type': TRICKLE_CT },
      params: { arn: encodeURIComponent(arn), transportId },
      body: TRICKLE_FRAG,
    });
    const res = makeRes();
    await patchAuth(req, res, () => {});
    await patchHandler(req, res);
    assert.strictEqual(res.statusCode, 204, 'trickle PATCH must 204');
    assert.ok(!res.headers.ETag, 'trickle PATCH must not rotate ETag');
    assert.strictEqual(entry.etag, initialEtag, 'trickle PATCH must not mutate entry.etag');
  }

  // 3. PATCH (restart, If-Match = current ETag) → 200 + new ETag
  let rotatedEtag;
  {
    const req = makeReq({
      method: 'PATCH',
      headers: { 'Content-Type': TRICKLE_CT, 'If-Match': initialEtag },
      params: { arn: encodeURIComponent(arn), transportId },
      body: RESTART_FRAG,
    });
    const res = makeRes();
    await patchAuth(req, res, () => {});
    await patchHandler(req, res);
    assert.strictEqual(res.statusCode, 200, 'restart PATCH (correct If-Match) must 200');
    assert.ok(res.headers.ETag, 'restart PATCH must emit fresh ETag');
    assert.notStrictEqual(res.headers.ETag, initialEtag, 'restart ETag must differ from POST ETag');
    assert.strictEqual(entry.etag, res.headers.ETag, 'entry.etag must be rotated to the new ETag');
    rotatedEtag = res.headers.ETag;
    assert.ok(typeof res.body === 'string' && res.body.includes('a=ice-ufrag:'),
      'restart body must contain new ice-ufrag from restartIce()');
  }

  // 4. PATCH (restart, If-Match = OLD ETag) → 412
  {
    const req = makeReq({
      method: 'PATCH',
      headers: { 'Content-Type': TRICKLE_CT, 'If-Match': initialEtag },
      params: { arn: encodeURIComponent(arn), transportId },
      body: RESTART_FRAG,
    });
    const res = makeRes();
    await patchAuth(req, res, () => {});
    await patchHandler(req, res);
    assert.strictEqual(res.statusCode, 412,
      'restart PATCH with stale If-Match (POST etag) must 412 after rotation');
    // Etag must NOT have been rotated by the failed precondition.
    assert.strictEqual(entry.etag, rotatedEtag,
      'failed restart must not mutate entry.etag');
  }
}

async function testEtagRotation() {
  const arn = 'arn:local:channel:integration/etag-rotation';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const roomManager = mockRoomManager({ rooms: [buildPublicRoom(arn)] });
  const transportManager = mockTransportManagerForIntegration();
  const router = mockRouter();

  const { transportId, etag: oldEtag } = await postWhep({
    arn, channelStore, transportManager, roomManager, router,
  });
  const entry = transportManager.transports.get(transportId);
  assert.strictEqual(entry.etag, oldEtag, 'pre-restart: entry.etag == POST etag');

  const [patchAuth, patchHandler] = loadPatchHandler({ channelStore, transportManager });
  const req = makeReq({
    method: 'PATCH',
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
    params: { arn: encodeURIComponent(arn), transportId },
    body: RESTART_FRAG,
  });
  const res = makeRes();
  await patchAuth(req, res, () => {});
  await patchHandler(req, res);
  assert.strictEqual(res.statusCode, 200);

  const newEtag = entry.etag;
  assert.ok(newEtag, 'entry.etag must be set after restart');
  assert.notStrictEqual(newEtag, oldEtag,
    'entry.etag must rotate on successful restart (old != new)');
  assert.strictEqual(newEtag, res.headers.ETag,
    'response ETag header must mirror the rotated entry.etag');
}

async function testPatchAfterTeardown() {
  const arn = 'arn:local:channel:integration/teardown';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const roomManager = mockRoomManager({ rooms: [buildPublicRoom(arn)] });
  const transportManager = mockTransportManagerForIntegration();
  const router = mockRouter();

  const { transportId } = await postWhep({
    arn, channelStore, transportManager, roomManager, router,
  });
  assert.ok(transportManager.transports.has(transportId),
    'pre-teardown: registry must contain the transport');

  // Simulate the DELETE handler's effect — the DELETE route in
  // src/api/channels/index.js is inlined and not factory-extractable; its
  // observable effect is `transportManager.transports.delete(transportId)`
  // (after closing the underlying transport). PATCHes against that id must
  // then 404.
  transportManager.transports.delete(transportId);

  const [patchAuth, patchHandler] = loadPatchHandler({ channelStore, transportManager });
  const req = makeReq({
    method: 'PATCH',
    headers: { 'Content-Type': TRICKLE_CT },
    params: { arn: encodeURIComponent(arn), transportId },
    body: TRICKLE_FRAG,
  });
  const res = makeRes();
  await patchAuth(req, res, () => {});
  await patchHandler(req, res);
  assert.strictEqual(res.statusCode, 404,
    'PATCH after DELETE-equivalent must 404 (transport not in registry)');
}

async function testWildcardIfMatchWithoutKnowingEtag() {
  const arn = 'arn:local:channel:integration/wildcard';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const roomManager = mockRoomManager({ rooms: [buildPublicRoom(arn)] });
  const transportManager = mockTransportManagerForIntegration();
  const router = mockRouter();

  const { transportId } = await postWhep({
    arn, channelStore, transportManager, roomManager, router,
  });
  // Intentionally do not capture/use the returned ETag — client uses `*`.

  const [patchAuth, patchHandler] = loadPatchHandler({ channelStore, transportManager });
  const req = makeReq({
    method: 'PATCH',
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
    params: { arn: encodeURIComponent(arn), transportId },
    body: RESTART_FRAG,
  });
  const res = makeRes();
  await patchAuth(req, res, () => {});
  await patchHandler(req, res);
  assert.strictEqual(res.statusCode, 200,
    'If-Match: * must succeed without knowing the current ETag');
  assert.ok(res.headers.ETag, 'wildcard restart must still emit ETag');
  assert.ok(res.body && res.body.includes('a=ice-ufrag:'),
    'wildcard restart body must contain fresh ICE creds');
}

async function testConcurrentRestartsSerialize() {
  const arn = 'arn:local:channel:integration/concurrent';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const roomManager = mockRoomManager({ rooms: [buildPublicRoom(arn)] });
  const transportManager = mockTransportManagerForIntegration();
  const router = mockRouter();

  const { transportId } = await postWhep({
    arn, channelStore, transportManager, roomManager, router,
  });
  const entry = transportManager.transports.get(transportId);

  const [patchAuth, patchHandler] = loadPatchHandler({ channelStore, transportManager });

  function buildRestartReqRes() {
    const req = makeReq({
      method: 'PATCH',
      headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
      params: { arn: encodeURIComponent(arn), transportId },
      body: RESTART_FRAG,
    });
    const res = makeRes();
    return { req, res };
  }

  const a = buildRestartReqRes();
  const b = buildRestartReqRes();

  // Run auth+handler concurrently. Auth is sync next() under the disabled
  // flag, so kicking off both handler invocations in parallel exercises
  // entry._patchLock.
  await patchAuth(a.req, a.res, () => {});
  await patchAuth(b.req, b.res, () => {});

  const before = transportManager._restartIceCallCount();
  const pA = patchHandler(a.req, a.res);
  const pB = patchHandler(b.req, b.res);
  await Promise.all([pA, pB]);

  assert.strictEqual(a.res.statusCode, 200, 'concurrent restart A must 200');
  assert.strictEqual(b.res.statusCode, 200, 'concurrent restart B must 200');
  assert.strictEqual(
    transportManager._restartIceCallCount() - before, 2,
    'transport.restartIce must be invoked exactly twice across both restarts (serialized, not coalesced)',
  );

  // Both responses set an ETag. Because PATCHes are serialized via
  // entry._patchLock, the SECOND response's ETag must be the one currently
  // stored on the entry.
  const etagA = a.res.headers.ETag;
  const etagB = b.res.headers.ETag;
  assert.ok(etagA && etagB, 'both responses must carry an ETag');
  assert.notStrictEqual(etagA, etagB, 'serialized restarts must produce distinct ETags');
  assert.strictEqual(entry.etag, etagB,
    'entry.etag must equal the LAST (second) restart’s ETag — proves serialization order');
}

async function testWrongTransportTypeViaRealHandler() {
  // Cross-check the unit test's wrong-type case against the real require()
  // path the integration test uses for the rest of the file. Seed a producer
  // entry directly (skipping POST, because POST always creates consumer-type)
  // and assert PATCH 404s.
  const arn = 'arn:local:channel:integration/wrong-type';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerForIntegration();

  const tid = 'transport-producer-seeded-1';
  transportManager.transports.set(tid, {
    transport: { id: tid, restartIce: async () => ({ usernameFragment: 'x', password: 'y' }) },
    type: 'producer',
    roomId: arn,
    etag: '"producer-etag"',
  });

  const [patchAuth, patchHandler] = loadPatchHandler({ channelStore, transportManager });
  const req = makeReq({
    method: 'PATCH',
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: RESTART_FRAG,
  });
  const res = makeRes();
  await patchAuth(req, res, () => {});
  await patchHandler(req, res);
  assert.strictEqual(res.statusCode, 404,
    'producer-type entry must 404 on WHEP PATCH — direction is enforced');
}

// ── Entrypoint ───────────────────────────────────────────────────────────────

async function main() {
  console.log('WHEP PATCH integration tests (POST → PATCH → DELETE round-trip)');

  // Disable WHEP_REQUIRE_AUTH so the auth middleware passes-through.
  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    await runTest('full happy-path round-trip: POST → trickle → restart → stale-restart 412',
      testFullRoundTrip);
    await runTest('ETag rotates on restart: entry.etag old !== new',
      testEtagRotation);
    await runTest('PATCH after DELETE-equivalent (registry removal) returns 404',
      testPatchAfterTeardown);
    await runTest('wildcard If-Match restart succeeds without knowing the ETag',
      testWildcardIfMatchWithoutKnowingEtag);
    await runTest('concurrent restarts serialize: 2× 200, restartIce called 2×, entry.etag == last',
      testConcurrentRestartsSerialize);
    await runTest('wrong transport type (producer) returns 404 via real PATCH require path',
      testWrongTransportTypeViaRealHandler);
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('test harness crashed:', e);
  process.exit(1);
});
