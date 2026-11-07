/**
 * Tests for two recently-added WHEP gaps not covered by test/whep.test.js:
 *
 *   Part A — POST 201 emits an `ETag` header (WHEP §4.4.1 strong entity-tag,
 *            consumed by the PATCH handler for ICE-restart If-Match
 *            precondition validation).
 *   Part B — DELETE /api/channels/:arn/whep/:transportId tears down a
 *            consumer transport. Must reject WHIP (producer) transports —
 *            a viewer-side teardown must NOT be able to close a publisher.
 *
 * Style mirrors test/whep.test.js for Part A (factory invoked directly with
 * mocked deps; `const [authMw, handler] = require('../src/api/channels/whep')(deps)`).
 * Part B mounts the actual channels router via express + a real Node HTTP
 * server — there's no supertest in this repo, but test/api/sessions tests
 * already use the same `http.createServer(app)` pattern for end-to-end
 * dispatch through real middleware chains.
 *
 * Lives in its own file (not extending whep.test.js) for merge isolation —
 * the parent suite is touched by other concurrent work, so a separate file
 * is safer to land.
 */

const assert = require('assert');
const http = require('http');

// ── SDP fixture (recvonly offer, audio + video) ──────────────────────────────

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

// ── Test doubles (copied from whep.test.js, then extended) ───────────────────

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
    end(b) { if (b !== undefined) this.body = b; return this; },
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

/**
 * Transport-manager mock variant that exposes `transports` as a public Map
 * (the existing whep.test.js mock exposes it as `_transports`). The WHEP
 * source at src/api/channels/whep.js:288 reads
 * `deps.transportManager.transports.get(tInfo.id)` to attach the freshly-
 * minted ETag — so the registry MUST be visible under that name for the
 * cross-handler etag contract to be exercised in tests.
 */
function mockTransportManager({ canConsumeResult = true } = {}) {
  const transports = new Map();
  const consumers = new Map();
  let transportIdCounter = 3000;
  let consumerIdCounter = 4000;
  return {
    transports, // public name — the WHEP source reads this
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
    canConsume() { return canConsumeResult; },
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

function makeRoomWithAV(arn, pubId = 'publisher-1') {
  return {
    roomId: arn,
    participants: new Map([
      [pubId, {
        id: pubId,
        producers: new Map([
          [`producer-audio-${pubId}`, { id: `producer-audio-${pubId}`, kind: 'audio' }],
          [`producer-video-${pubId}`, { id: `producer-video-${pubId}`, kind: 'video' }],
        ]),
      }],
    ]),
  };
}

// ── Test runner ──────────────────────────────────────────────────────────────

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

// ── Part A: POST emits ETag ─────────────────────────────────────────────────

/**
 * Exercise a happy-path POST and return the configured deps + res so each
 * Part-A test can assert against a known-good response without duplicating
 * the boilerplate.
 */
async function performHappyPost({ arn = 'arn:local:channel:test/etag-test' } = {}) {
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const roomManager = mockRoomManager({ rooms: [makeRoomWithAV(arn)] });
  const transportManager = mockTransportManager();
  const router = mockRouter();

  const flags = require('../src/config/flags');
  const origWhepRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    const [authMw, handler] = require('../src/api/channels/whep')({
      channelStore, roomManager, transportManager, router,
    });
    const req = makeReq({
      params: { arn: encodeURIComponent(arn) },
      body: VALID_RECVONLY_SDP,
    });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    return { res, transportManager };
  } finally {
    flags.WHEP_REQUIRE_AUTH = origWhepRequireAuth;
  }
}

async function testPostEmitsEtagHeader() {
  const { res } = await performHappyPost();
  assert.strictEqual(res.statusCode, 201, 'happy path should 201');
  assert.ok(res.headers.ETag, 'ETag response header must be set on 201');
  assert.ok(
    /^"[0-9a-f]{16}"$/.test(res.headers.ETag),
    `ETag should match /^"[0-9a-f]{16}"$/ (quoted hex from crypto.randomBytes(8).toString('hex')), got ${res.headers.ETag}`,
  );
}

async function testPostStoresEtagOnTransportEntry() {
  const { res, transportManager } = await performHappyPost();
  assert.strictEqual(res.statusCode, 201);
  // The transport entry the source mutates is the one keyed by tInfo.id.
  // Our mock stores the transport object directly under that key, so
  // `entry.etag` lands on the transport itself.
  const entries = Array.from(transportManager.transports.values());
  assert.strictEqual(entries.length, 1, 'one consumer transport seeded');
  const entry = entries[0];
  assert.ok(entry.etag, 'entry.etag must be populated on the transport-manager entry');
  assert.strictEqual(
    entry.etag,
    res.headers.ETag,
    'entry.etag must equal the ETag returned to the client (cross-handler contract for PATCH If-Match)',
  );
}

async function testEtagIsUniquePerPost() {
  // Two successive POSTs should produce two different etags. Birthday-paradox
  // collision on 64 bits of randomness is ~1 in 2^32 per pair — effectively
  // never, so this catches the "etag is a constant" regression but tolerates
  // genuine randomness.
  const { res: a } = await performHappyPost({ arn: 'arn:local:channel:test/etag-a' });
  const { res: b } = await performHappyPost({ arn: 'arn:local:channel:test/etag-b' });
  assert.strictEqual(a.statusCode, 201);
  assert.strictEqual(b.statusCode, 201);
  assert.ok(a.headers.ETag && b.headers.ETag, 'both responses must carry ETag');
  assert.notStrictEqual(
    a.headers.ETag, b.headers.ETag,
    'two POSTs must yield distinct ETags (catches constant/hardcoded-etag regression)',
  );
}

// ── Part B: DELETE handler ──────────────────────────────────────────────────

/**
 * Mount the real channels router on an express app and expose a `request()`
 * helper that dispatches via Node http. This lets the DELETE tests exercise
 * the actual route table (playbackAuthMiddleware → inline DELETE handler)
 * rather than a hand-copied closure.
 *
 * The router pulls in several heavy modules (rate-limit factories, transport
 * sub-router, etc.) but its top-level redirect middleware short-circuits to
 * next() when `deps.redisMesh` is absent — see src/api/channels/index.js:285.
 * Likewise playbackAuthMiddleware lets requests through whenever the channel
 * has neither `authorized:true` nor `type:'PRIVATE'`.
 */
function buildChannelsApp(deps) {
  const express = require('express');
  const channelsFactory = require('../src/api/channels');
  const app = express();
  // WHEP auth (on by default since 2026-11-07) is built at factory time and
  // covered in test/api/channels/transport-channel-binding.test.js; these
  // tests are about the DELETE semantics, so build the router with it off.
  const f = require('../src/config/flags');
  const orig = f.WHEP_REQUIRE_AUTH;
  f.WHEP_REQUIRE_AUTH = false;
  try {
    app.use('/api/channels', channelsFactory(deps));
  } finally {
    f.WHEP_REQUIRE_AUTH = orig;
  }
  return app;
}

function request(app, method, urlPath, { headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
      const options = {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: method.toUpperCase(),
        headers: {
          'Content-Length': Buffer.byteLength(bodyStr || ''),
          ...headers,
        },
      };
      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, headers: res.headers, body: data });
        });
      });
      req.on('error', (err) => { server.close(); reject(err); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

/**
 * Builds a transport manager mock with seeded entries shaped the way the
 * inline DELETE handler expects: `entry = { transport, type, ... }`. Each
 * seeded transport gets its own close-spy so the test can verify the
 * handler actually called `.close()`.
 */
function mockTransportManagerForDelete() {
  const transports = new Map();
  const closeSpies = new Map();
  return {
    transports,
    closeSpies,
    seed(id, { type = 'consumer' } = {}) {
      const spy = { fired: false };
      closeSpies.set(id, spy);
      const transport = {
        id,
        iceParameters: { usernameFragment: 'orig-ufrag' },
        iceCandidates: [],
        dtlsParameters: {},
        observer: { on: () => {}, off: () => {}, once: () => {} },
        close: () => { spy.fired = true; },
      };
      const entry = {
        transport,
        type,
        roomId: 'arn:local:channel:test/whep-delete',
        participantId: 'v',
        createdAt: new Date(),
      };
      transports.set(id, entry);
      return { entry, spy };
    },
  };
}

function buildDeleteDeps({ channels = [] } = {}) {
  return {
    channelStore: mockChannelStore({ channels }),
    transportManager: mockTransportManagerForDelete(),
    roomManager: mockRoomManager(),
    router: mockRouter(),
  };
}

const PUBLIC_CHANNEL_ARN = 'arn:local:channel:test/whep-delete';

async function testDeleteWhepReturns204() {
  const deps = buildDeleteDeps({ channels: [{ arn: PUBLIC_CHANNEL_ARN, streamKey: 'k' }] });
  const tid = 'transport-del-1';
  deps.transportManager.seed(tid, { type: 'consumer' });
  const app = buildChannelsApp(deps);

  const r = await request(app, 'DELETE',
    `/api/channels/${encodeURIComponent(PUBLIC_CHANNEL_ARN)}/whep/${tid}`);

  assert.strictEqual(r.status, 204, 'DELETE on consumer transport must return 204');
  assert.ok(!r.body || r.body.length === 0, '204 must have empty body');
}

async function testDeleteRemovesEntryAndClosesTransport() {
  const deps = buildDeleteDeps({ channels: [{ arn: PUBLIC_CHANNEL_ARN, streamKey: 'k' }] });
  const tid = 'transport-del-2';
  const { spy } = deps.transportManager.seed(tid, { type: 'consumer' });
  const app = buildChannelsApp(deps);

  assert.strictEqual(deps.transportManager.transports.has(tid), true, 'precondition: seeded');

  const r = await request(app, 'DELETE',
    `/api/channels/${encodeURIComponent(PUBLIC_CHANNEL_ARN)}/whep/${tid}`);

  assert.strictEqual(r.status, 204);
  assert.strictEqual(
    deps.transportManager.transports.has(tid), false,
    'DELETE must remove the entry from transportManager.transports',
  );
  assert.strictEqual(spy.fired, true, 'DELETE must call transport.close()');
}

async function testDeleteOnUnknownTransportReturns204() {
  const deps = buildDeleteDeps({ channels: [{ arn: PUBLIC_CHANNEL_ARN, streamKey: 'k' }] });
  // Note: do NOT seed an entry.
  const app = buildChannelsApp(deps);

  const r = await request(app, 'DELETE',
    `/api/channels/${encodeURIComponent(PUBLIC_CHANNEL_ARN)}/whep/transport-nope`);

  // Idempotent DELETE — already-gone returns 204, so clients can't distinguish
  // "never existed" from "already reaped by observer.close" and don't log a
  // 4xx for routine cleanup-after-cleanup.
  assert.strictEqual(r.status, 204, 'unknown transportId must 204 (idempotent)');
}

async function testDeleteRejectsWhipTransport() {
  // Security guard: a WHEP DELETE must NOT close a producer (WHIP) transport.
  // We seed an entry typed as 'producer' and verify the WHEP DELETE route
  // surfaces it as 404 — indistinguishable from "doesn't exist" so a viewer
  // can't even probe for publisher transport ids.
  const deps = buildDeleteDeps({ channels: [{ arn: PUBLIC_CHANNEL_ARN, streamKey: 'k' }] });
  const tid = 'transport-whip-victim';
  const { spy } = deps.transportManager.seed(tid, { type: 'producer' });
  const app = buildChannelsApp(deps);

  const r = await request(app, 'DELETE',
    `/api/channels/${encodeURIComponent(PUBLIC_CHANNEL_ARN)}/whep/${tid}`);

  assert.strictEqual(r.status, 404, 'WHEP DELETE on a producer transport must return 404');
  assert.strictEqual(
    deps.transportManager.transports.has(tid), true,
    'WHIP (producer) transport must NOT be removed by WHEP DELETE',
  );
  assert.strictEqual(spy.fired, false, 'WHIP transport.close() must NOT fire from WHEP DELETE');
}

async function testDeleteIdempotentOnSecondCall() {
  const deps = buildDeleteDeps({ channels: [{ arn: PUBLIC_CHANNEL_ARN, streamKey: 'k' }] });
  const tid = 'transport-idempotent';
  deps.transportManager.seed(tid, { type: 'consumer' });
  const app = buildChannelsApp(deps);

  const first = await request(app, 'DELETE',
    `/api/channels/${encodeURIComponent(PUBLIC_CHANNEL_ARN)}/whep/${tid}`);
  assert.strictEqual(first.status, 204, 'first DELETE returns 204');

  const second = await request(app, 'DELETE',
    `/api/channels/${encodeURIComponent(PUBLIC_CHANNEL_ARN)}/whep/${tid}`);
  assert.strictEqual(second.status, 204, 'second DELETE on same id returns 204 (idempotent — entry already gone)');
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== WHEP POST ETag + DELETE handler tests ===');
  const results = [];

  // Part A — POST emits ETag
  results.push(await runTest('POST 201 sets ETag response header (quoted 16-hex)', testPostEmitsEtagHeader));
  results.push(await runTest('POST stores etag on the transport-manager entry (PATCH If-Match contract)', testPostStoresEtagOnTransportEntry));
  results.push(await runTest('two POSTs yield distinct ETags (rules out constant regression)', testEtagIsUniquePerPost));

  // Part B — DELETE
  results.push(await runTest('DELETE on consumer transport returns 204', testDeleteWhepReturns204));
  results.push(await runTest('DELETE removes entry from registry AND calls transport.close()', testDeleteRemovesEntryAndClosesTransport));
  results.push(await runTest('DELETE on unknown transportId returns 204 (idempotent)', testDeleteOnUnknownTransportReturns204));
  results.push(await runTest('DELETE refuses to tear down a WHIP (producer) transport (404, no close)', testDeleteRejectsWhipTransport));
  results.push(await runTest('DELETE idempotent: first 204, second 204', testDeleteIdempotentOnSecondCall));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
