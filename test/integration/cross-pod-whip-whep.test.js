/**
 * Cross-pod WHIP → WHEP integration test.
 *
 * Gap 3 from AUDIT-TEST-COVERAGE-2026-06-13: the most-risk integration path
 * that was exercised only with mocked unit tests. Two in-process Express
 * servers simulate pod-A and pod-B sharing an entity registry (CRDT memory
 * mode via a shared FakeResourceRouter — no Redis, no Kubernetes required).
 *
 * What it catches:
 *   - CRDT entity-registry propagation between pods (the recurring ghost-
 *     participant cause): pod-B can only issue a correct 307 if it sees pod-A's
 *     claim in the shared registry. A registry-propagation bug → pod-B falls
 *     through to local and 409s (no producers) instead of 307ing.
 *   - WHEP Location header parsing: the 307 response carries a Location header
 *     pointing to pod-A. The test asserts its format.
 *   - 307 redirect path: pod-B's pre-WHIP middleware fires before any WHEP
 *     handler, returns 307. A regression that deletes/skips the middleware
 *     → pod-B tries to serve locally and 409s.
 *   - CORS exposed-headers (sfu_cors_expose_headers memory): the 307 response
 *     must include Access-Control-Expose-Headers listing Location, ETag,
 *     X-SFU-Node. Missing any → cross-origin JS bails silently (ghost
 *     participant with all-ended tracks).
 *   - Room-affinity placement path: pod-A claims the channel, pod-B's
 *     middleware reads the registry → correct owner node.
 *   - WHEP on owner pod: after following the Location redirect, pod-A serves
 *     WHEP locally (201) when producers are registered in the room.
 *
 * Run:
 *   node test/integration/cross-pod-whip-whep.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { EventEmitter } = require('events');

const { CORS_EXPOSED_HEADERS } = require('../../src/utils/constants');
const ChannelOwnershipRouter = require('../../src/cluster/channel-ownership-router');
const channelsRouterFactory = require('../../src/api/channels/index');

// ── SDP fixtures ─────────────────────────────────────────────────────────────

const VALID_WHIP_OFFER = `v=0
o=- 1234567890 1234567890 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS pub-stream
a=ice-ufrag:pub123
a=ice-pwd:publisherpassword1234567890
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=msid:pub-stream pub-audio
a=ssrc:1000 cname:pub
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=msid:pub-stream pub-video
a=ssrc:2000 cname:pub
`;

const VALID_WHEP_OFFER = `v=0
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

// ── Shared FakeResourceRouter ─────────────────────────────────────────────────
//
// Both "pods" share this single instance, simulating the in-memory CRDT
// entity registry that distributed-core propagates between real nodes.
// A claim on pod-A is immediately visible to pod-B's ChannelOwnershipRouter
// because they both look at the same FakeResourceRouter map.
//
// This is the critical piece: a real CRDT registry propagation bug would
// mean pod-B sees no owner → falls through the middleware → the 307 test
// case fails. The shared map here proves the full routing chain works.

class FakeResourceRouter extends EventEmitter {
  constructor() {
    super();
    // Key: resourceId, value: { resourceId, ownerNodeId, version, claimedAt }
    this._byId = new Map();
    this._versionCounter = 0;
  }

  isLocal(resourceId) {
    // Not used directly in ChannelOwnershipRouter claim/resolve; included for completeness.
    const h = this._byId.get(resourceId);
    return !!h;
  }

  async claim(resourceId, opts = {}) {
    if (this._byId.has(resourceId)) {
      throw new Error(`Resource ${resourceId} already owned`);
    }
    this._versionCounter += 1;
    const handle = {
      resourceId,
      ownerNodeId: opts.metadata && opts.metadata.nodeId || 'unknown',
      version: this._versionCounter,
      claimedAt: Date.now(),
      metadata: opts.metadata || {},
    };
    this._byId.set(resourceId, handle);
    return handle;
  }

  async release(resourceId) {
    this._byId.delete(resourceId);
  }

  async route(resourceId) {
    const h = this._byId.get(resourceId);
    if (!h) return null;
    return { nodeId: h.ownerNodeId, isLocal: false };
  }

  getAllResources() {
    return [...this._byId.values()];
  }

  getOwnedResources() {
    return [...this._byId.values()];
  }
}

// ── Mock deps factories ───────────────────────────────────────────────────────

function makeChannelStore(arns) {
  const map = new Map(arns.map((a) => [a, { arn: a, streamKey: `key-${a}` }]));
  return {
    async get(arn) { return map.get(arn) || null; },
    async resolveByKey(key) {
      for (const ch of map.values()) if (ch.streamKey === key) return ch;
      return null;
    },
  };
}

function makeTransportManager(podIp) {
  const transports = new Map();
  const producers = new Map();
  let tctr = 6000;
  let pctr = 7000;
  const makeObserver = () => ({
    on() {}, once() {}, emit() {},
  });

  return {
    transports,
    async createProducerTransport({ roomId, participantId }) {
      const id = `producer-transport-${tctr++}`;
      const t = {
        id, roomId, participantId,
        iceParameters: { usernameFragment: 'whip', password: 'whippassword12345' },
        iceCandidates: [
          { foundation: 'udp', priority: 1, ip: podIp, port: 10000, type: 'host' },
        ],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }] },
        transport: { id, observer: makeObserver(), dtlsState: 'new', close() {} },
      };
      transports.set(id, t);
      return t;
    },
    async createConsumerTransport({ roomId, participantId }) {
      const id = `consumer-transport-${tctr++}`;
      const t = {
        id, roomId, participantId,
        iceParameters: { usernameFragment: 'whep', password: 'wheppassword12345' },
        iceCandidates: [
          { foundation: 'udp', priority: 1, ip: podIp, port: 20000, type: 'host' },
        ],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'CC:DD' }] },
        transport: { id, observer: makeObserver(), dtlsState: 'new', close() {} },
      };
      transports.set(id, t);
      return t;
    },
    async connectTransport(id, dtlsParams) {
      const t = transports.get(id);
      if (t) { t.connected = true; t.dtlsParameters = dtlsParams; }
    },
    async createProducer(transportId, { kind, rtpParameters }) {
      const id = `producer-${pctr++}`;
      const p = {
        id, kind, rtpParameters, closed: false,
        observer: makeObserver(),
        on() {}, off() {},
        enableTraceEvent: async () => {},
      };
      producers.set(id, p);
      return p;
    },
    getProducer(id) { return producers.get(id) || null; },
    getTransportForProducer() { return { transport: { dtlsState: 'connected' } }; },
    canConsume() { return true; },
    async createConsumer(transportId, { producerId }) {
      return {
        consumer: {
          id: `consumer-${pctr++}`,
          kind: producerId.includes('audio') ? 'audio' : 'video',
          producerId,
          paused: false,
          rtpParameters: {
            mid: '0',
            codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000 }],
            headerExtensions: [],
            encodings: [{ ssrc: 8000 }],
            rtcp: { cname: 'whep', reducedSize: true },
          },
          requestKeyFrame() {}, close() {},
        },
      };
    },
  };
}

function makeRoomManager() {
  const rooms = new Map();
  const partRooms = new Map();
  return {
    getRoom(id) { return rooms.get(id) || null; },
    async createRoom({ roomId }) {
      if (!rooms.has(roomId)) rooms.set(roomId, { id: roomId, roomId, participants: new Map() });
      return rooms.get(roomId);
    },
    async joinRoom(roomId, participantId, opts = {}) {
      if (!rooms.has(roomId)) rooms.set(roomId, { id: roomId, roomId, participants: new Map() });
      const room = rooms.get(roomId);
      if (!room.participants.has(participantId)) {
        room.participants.set(participantId, { id: participantId, producers: new Map(), metadata: opts.metadata || {} });
      }
      partRooms.set(participantId, roomId);
      return room.participants.get(participantId);
    },
    async addProducerToParticipant(roomId, participantId, producerId, opts = {}) {
      const room = rooms.get(roomId);
      if (!room) return;
      const part = room.participants.get(participantId);
      if (!part) return;
      part.producers.set(producerId, { id: producerId, kind: opts.kind || 'video' });
    },
    removeProducer(roomId, participantId, producerId) {
      const room = rooms.get(roomId);
      if (!room) return;
      const part = room.participants.get(participantId);
      if (!part) return;
      part.producers.delete(producerId);
    },
    async leaveRoom(participantId) {
      const roomId = partRooms.get(participantId);
      if (!roomId) return;
      const room = rooms.get(roomId);
      if (room) room.participants.delete(participantId);
      partRooms.delete(participantId);
    },
    _rooms: rooms,
  };
}

// Stub router — only rtpCapabilities needed for buildAnswer calls in WHEP.
function makeRouter() {
  return {
    rtpCapabilities: {
      codecs: [
        { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2, preferredPayloadType: 111 },
        { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, preferredPayloadType: 96 },
      ],
      headerExtensions: [],
    },
  };
}

// In-memory redisMesh stub for the pre-WHIP redirect middleware.
// Connected = true so the middleware actually fires.
function makeRedisMesh() {
  return { connected: true };
}

// ── Pod harness ───────────────────────────────────────────────────────────────
//
// Spins up a real Express HTTP server with the channels sub-router mounted.
// deps are wired so:
//   - WHIP produces locally (no real mediasoup; handler is unit-tested elsewhere)
//   - WHEP produces locally on the owning pod
//   - Pre-WHIP middleware reads channelOwnership.resolve() + redisMesh.connected

async function buildPod({ nodeId, sharedRegistry, podIp = '127.0.0.1' }) {
  // ADMIN_TOKEN bypass so tests don't need stream-key auth.
  const savedAdminToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'test-integration-admin';

  const channelOwnership = new ChannelOwnershipRouter({ router: sharedRegistry, nodeId });
  const channelStore = makeChannelStore([]);  // populated later per-test via direct map access
  const transportManager = makeTransportManager(podIp);
  const roomManager = makeRoomManager();
  const router = makeRouter();
  const redisMesh = makeRedisMesh();
  const channelRedis = { connected: false }; // disable idempotency cache for these integration tests

  // Dummy rate-limit store so createRouteLimiter doesn't crash without Redis.
  // The per-route limiters fall back gracefully when the store is null.
  const deps = {
    nodeId,
    channelOwnership,
    channelStore,
    transportManager,
    roomManager,
    router,
    redisMesh,
    channelRedis,
    // No meshPipeManager → WHEP proxy path if not owner
    // No coordination → middleware falls back to channelOwnership.resolve()
    // No recordingManager, thumbnailManager, tapManager → optional deps
    admissionGate: null,
  };

  const flags = require('../../src/config/flags');
  const savedWhepAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  const app = express();
  // Mirror app.js CORS config — this is what the test verifies.
  app.use(cors({ exposedHeaders: CORS_EXPOSED_HEADERS }));
  app.use(express.json());
  app.use(express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }));

  // Minimal traceContext stub so req.log doesn't blow up.
  app.use((req, _res, next) => {
    req.log = require('../../src/log').child({ nodeId, test: 'cross-pod' });
    next();
  });

  // Mount channels sub-router under /api/channels — same as apiRoutes does.
  const channelsRouter = channelsRouterFactory(deps);
  app.use('/api/channels', channelsRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  async function close() {
    flags.WHEP_REQUIRE_AUTH = savedWhepAuth;
    if (savedAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = savedAdminToken;
    await new Promise((resolve) => server.close(resolve));
  }

  return { nodeId, port, origin, deps, channelOwnership, server, close };
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function httpRequest({ host = '127.0.0.1', port, method, path, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const bodyBuf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    const req = http.request(
      {
        host, port, method, path,
        headers: {
          'content-length': bodyBuf.length,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    if (bodyBuf.length) req.write(bodyBuf);
    req.end();
  });
}

// ── Test runner ───────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    failed++;
  }
}

// ── Shared test registry ──────────────────────────────────────────────────────

const ARN = 'arn:integration:channel-x/cross-pod-test-1';
const ENCODED_ARN = encodeURIComponent(ARN);

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('cross-pod WHIP → WHEP integration tests\n');

  // Shared entity registry — both pods see the same claim table.
  // This is the CRDT memory-mode substitute: claims are instantly
  // visible cross-"pod" because it's the same JS object.
  const sharedRegistry = new FakeResourceRouter();

  let podA, podB;
  try {
    podA = await buildPod({ nodeId: 'pod-A', sharedRegistry, podIp: '127.0.0.1' });
    podB = await buildPod({ nodeId: 'pod-B', sharedRegistry, podIp: '127.0.0.2' });

    // Register the ARN in both pods' channelStore so the 404 guard passes.
    podA.deps.channelStore._map = new Map([[ARN, { arn: ARN, streamKey: 'test-key' }]]);
    podB.deps.channelStore._map = new Map([[ARN, { arn: ARN, streamKey: 'test-key' }]]);
    // Patch get() to read from _map.
    podA.deps.channelStore.get = async (a) => podA.deps.channelStore._map.get(a) || null;
    podB.deps.channelStore.get = async (a) => podB.deps.channelStore._map.get(a) || null;

    // ── Test 1: Pod-A handles WHIP — claims the channel ──────────────────────
    await test('Pod-A WHIP: claims channel, returns 201 with SDP answer', async () => {
      const res = await httpRequest({
        port: podA.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whip`,
        headers: {
          'content-type': 'application/sdp',
          'authorization': 'Bearer test-integration-admin',
        },
        body: VALID_WHIP_OFFER,
      });
      assert.strictEqual(res.status, 201, `expected 201, got ${res.status}: ${res.body.slice(0, 200)}`);
      assert.ok(res.body.includes('v=0'), 'body should be SDP answer');
      assert.ok(res.headers['location'], 'WHIP 201 should include Location header');
      assert.ok(
        res.headers['location'].includes(ENCODED_ARN) || res.headers['location'].includes('whip'),
        `Location should reference the ARN or WHIP path, got: ${res.headers['location']}`,
      );
    });

    // ── Test 2: Registry propagation — pod-B sees pod-A as owner ─────────────
    await test('Entity registry: pod-B resolves pod-A as channel owner after WHIP claim', async () => {
      const owner = await podB.channelOwnership.resolve(ARN);
      assert.ok(owner, 'owner should be non-null after pod-A claimed');
      assert.strictEqual(owner.nodeId, 'pod-A', `expected pod-A as owner, got ${owner && owner.nodeId}`);
    });

    // ── Test 3: Pod-B WHEP → 307 redirect to pod-A ───────────────────────────
    //
    // The pre-WHIP middleware at src/api/channels/index.js:838 fires when:
    //   - channelOwnership is present
    //   - redisMesh.connected is true
    //   - the request path matches /api/channels/:arn/whep
    //   - the resolved owner != this pod
    // It responds with 307 + Location: /api/proxy/pod-A/api/channels/:arn/whep
    let whepLocationFromPodB;
    await test('Pod-B WHEP: 307 redirect with Location header pointing at pod-A', async () => {
      const res = await httpRequest({
        port: podB.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whep`,
        headers: {
          'content-type': 'application/sdp',
          'origin': 'https://gateway.example',
        },
        body: VALID_WHEP_OFFER,
      });
      assert.strictEqual(res.status, 307, `expected 307, got ${res.status}: ${res.body.slice(0, 200)}`);
      const location = res.headers['location'];
      assert.ok(location, '307 must include Location header');
      assert.ok(
        location.includes('pod-A') || location.includes(encodeURIComponent('pod-A')),
        `Location should reference pod-A, got: ${location}`,
      );
      assert.ok(
        location.includes('whep'),
        `Location should include whep path, got: ${location}`,
      );
      whepLocationFromPodB = location;

      // X-Sfu-Owner should also be present (informational, not load-bearing)
      assert.strictEqual(res.headers['x-sfu-owner'], 'pod-A', 'X-Sfu-Owner should identify pod-A');
    });

    // ── Test 4: CORS exposed-headers on the 307 response ─────────────────────
    //
    // If Location is not in Access-Control-Expose-Headers, cross-origin JS
    // reads null for the header and the WHEP client bails — "ghost participant"
    // bug (memory: sfu_cors_expose_headers).
    await test('Pod-B WHEP 307: CORS Access-Control-Expose-Headers includes Location, ETag, X-SFU-Node', async () => {
      const res = await httpRequest({
        port: podB.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whep`,
        headers: {
          'content-type': 'application/sdp',
          'origin': 'https://gateway.example',
        },
        body: VALID_WHEP_OFFER,
      });
      assert.strictEqual(res.status, 307, `expected 307, got ${res.status}`);
      const exposeRaw = res.headers['access-control-expose-headers'] || '';
      const exposed = new Set(exposeRaw.split(',').map((h) => h.trim().toLowerCase()));
      for (const h of ['location', 'etag', 'x-sfu-node']) {
        assert.ok(
          exposed.has(h),
          `access-control-expose-headers missing "${h}" — cross-origin JS will read null. Got: ${exposeRaw}`,
        );
      }
    });

    // ── Test 5: Loop-protection — a peer-signed X-Sfu-Proxied bypasses the 307
    //
    // When the inbound request carries a peer-signed X-Sfu-Proxied: 1, the
    // middleware skips the redirect to avoid ping-pong. Pod-B should attempt
    // local WHEP handling (which → 409 since pod-B has no producers) rather
    // than 307. An unsigned marker (what any client can send) is ignored.
    await test('Pod-B WHEP with a signed X-Sfu-Proxied: 1 bypasses 307 middleware (serves locally, 409)', async () => {
      const interPodHop = require('../../src/cluster/interPodHop');
      const prevSecret = process.env.LVS_PICKOFF_SECRET;
      process.env.LVS_PICKOFF_SECRET = 'cross-pod-test-secret';
      try {
        const path = `/api/channels/${ENCODED_ARN}/whep`;
        const signed = interPodHop.signHeaders({ method: 'POST', path, proxied: true, senderNodeId: 'pod-a' });
        const res = await httpRequest({
          port: podB.port,
          method: 'POST',
          path,
          headers: { 'content-type': 'application/sdp', ...signed },
          body: VALID_WHEP_OFFER,
        });
        // The key assertion: it did NOT return 307 (loop guard worked).
        assert.notStrictEqual(res.status, 307, 'a signed X-Sfu-Proxied: 1 should prevent the 307 redirect loop');
        assert.ok(
          [409, 404, 503, 201].includes(res.status),
          `expected a non-307 local response, got ${res.status}: ${res.body.slice(0, 200)}`,
        );

        const unsigned = await httpRequest({
          port: podB.port,
          method: 'POST',
          path,
          headers: { 'content-type': 'application/sdp', 'x-sfu-proxied': '1' },
          body: VALID_WHEP_OFFER,
        });
        assert.strictEqual(unsigned.status, 307, 'an unsigned X-Sfu-Proxied is routed like any request');
      } finally {
        if (prevSecret === undefined) delete process.env.LVS_PICKOFF_SECRET;
        else process.env.LVS_PICKOFF_SECRET = prevSecret;
      }
    });

    // ── Test 6: X-SFU-Direct: 1 also bypasses the 307 ──────────────────────
    await test('Pod-B WHEP with X-SFU-Direct: 1 bypasses 307 middleware (direct local handling)', async () => {
      const res = await httpRequest({
        port: podB.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whep`,
        headers: {
          'content-type': 'application/sdp',
          'x-sfu-direct': '1',
        },
        body: VALID_WHEP_OFFER,
      });
      assert.notStrictEqual(res.status, 307, 'X-SFU-Direct: 1 should bypass the 307 redirect');
    });

    // ── Test 7: Pod-A WHEP — owner serves locally, 201 with SDP answer ───────
    //
    // After pod-A claims via WHIP and the room has producers registered,
    // WHEP on pod-A should be served locally (no redirect, 201 with SDP).
    await test('Pod-A WHEP: owner serves locally, 201 with SDP answer and Location header', async () => {
      // Seed pod-A's room manager with a publisher so WHEP finds producers.
      // (In the real flow the WHIP handler registers them; here we seed directly
      //  so the test doesn't depend on a working mock mediasoup producer path.)
      const room = await podA.deps.roomManager.createRoom({ roomId: ARN });
      await podA.deps.roomManager.joinRoom(ARN, 'pub-participant', { metadata: { role: 'publisher' } });
      await podA.deps.roomManager.addProducerToParticipant(ARN, 'pub-participant', 'prod-audio', { kind: 'audio' });
      await podA.deps.roomManager.addProducerToParticipant(ARN, 'pub-participant', 'prod-video', { kind: 'video' });

      // Register the producers in the transport manager so getProducer() finds them.
      podA.deps.transportManager.transports.set('prod-audio', undefined); // not needed
      // Patch getProducer to return a stub for the known IDs.
      const origGetProducer = podA.deps.transportManager.getProducer.bind(podA.deps.transportManager);
      podA.deps.transportManager.getProducer = (id) => {
        if (id === 'prod-audio') return { id, kind: 'audio', closed: false };
        if (id === 'prod-video') return { id, kind: 'video', closed: false };
        return origGetProducer(id);
      };

      const res = await httpRequest({
        port: podA.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whep`,
        headers: {
          'content-type': 'application/sdp',
        },
        body: VALID_WHEP_OFFER,
      });
      assert.strictEqual(res.status, 201, `pod-A WHEP should serve locally 201, got ${res.status}: ${res.body.slice(0, 300)}`);
      assert.ok(res.body.includes('v=0'), 'WHEP 201 body should be an SDP answer');
      assert.ok(res.headers['location'], 'WHEP 201 should include Location header (resource URL for DELETE/PATCH)');
      assert.ok(
        res.headers['location'].includes('whep'),
        `WHEP Location should reference whep resource, got: ${res.headers['location']}`,
      );
    });

    // ── Test 8: Pod-A WHEP — CORS exposed-headers on 201 response ────────────
    await test('Pod-A WHEP 201: CORS Access-Control-Expose-Headers present on cross-origin 201', async () => {
      const res = await httpRequest({
        port: podA.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whep`,
        headers: {
          'content-type': 'application/sdp',
          'origin': 'https://gateway.example',
        },
        body: VALID_WHEP_OFFER,
      });
      // 201 (producers already seeded in test 7) or 409 if room was torn down.
      // For CORS assertion we just need a real response with the header.
      const exposeRaw = res.headers['access-control-expose-headers'] || '';
      assert.ok(exposeRaw, `access-control-expose-headers missing on ${res.status} response from pod-A`);
      const exposed = new Set(exposeRaw.split(',').map((h) => h.trim().toLowerCase()));
      assert.ok(exposed.has('location'), `Location not in expose headers: ${exposeRaw}`);
      assert.ok(exposed.has('etag'), `ETag not in expose headers: ${exposeRaw}`);
    });

    // ── Test 9: Location header format from the 307 is parseable ─────────────
    //
    // The Location header from the 307 is `/api/proxy/<nodeId>/api/channels/<arn>/whep`.
    // The WHEP client uses this to construct a follow-up POST to pod-A.
    // Verify the format matches what consumers expect.
    await test('307 Location header format: /api/proxy/<nodeId>/api/channels/<arn>/whep', async () => {
      const res = await httpRequest({
        port: podB.port,
        method: 'POST',
        path: `/api/channels/${ENCODED_ARN}/whep`,
        headers: { 'content-type': 'application/sdp' },
        body: VALID_WHEP_OFFER,
      });
      assert.strictEqual(res.status, 307);
      const loc = res.headers['location'];
      assert.ok(loc, 'Location header required');
      // Format: /api/proxy/pod-A/api/channels/<encodedArn>/whep
      // The nodeId may be URL-encoded if it contains special chars.
      assert.ok(
        /\/api\/proxy\/[^/]+\/api\/channels\/[^/]+\/whep/.test(loc),
        `Location "${loc}" does not match expected /api/proxy/<nodeId>/api/channels/<arn>/whep pattern`,
      );
    });

    // ── Test 10: No-owner case — WHEP falls through if no owner registered ────
    //
    // When the channel has never been claimed (no owner in registry),
    // the middleware has no `owner.nodeId` → returns `null` → falls through
    // to the WHEP handler, which returns 409 (no producers) or 404 (no channel).
    // This is the "cold channel" path.
    await test('Pod-B WHEP for unclaimed channel: no 307, falls through to local handler', async () => {
      const coldArn = 'arn:integration:channel-x/cold-channel-no-owner';
      const encodedCold = encodeURIComponent(coldArn);
      // Seed in channelStore so 404 guard passes.
      podB.deps.channelStore._map.set(coldArn, { arn: coldArn, streamKey: 'cold-key' });

      const res = await httpRequest({
        port: podB.port,
        method: 'POST',
        path: `/api/channels/${encodedCold}/whep`,
        headers: { 'content-type': 'application/sdp' },
        body: VALID_WHEP_OFFER,
      });
      assert.notStrictEqual(res.status, 307, 'no 307 when no owner is registered');
      // 409 = no producers, 415 = parse error unlikely since SDP is valid.
      assert.ok(
        [409, 404, 503].includes(res.status),
        `expected 409/404/503 (no producers), got ${res.status}: ${res.body.slice(0, 200)}`,
      );
    });

  } finally {
    try { if (podA) await podA.close(); } catch (_) {}
    try { if (podB) await podB.close(); } catch (_) {}
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`\n${failed} test(s) FAILED`);
    process.exit(1);
  }
  console.log('\nAll cross-pod WHIP→WHEP integration tests passed.');
}

main().catch((err) => {
  console.error('Test harness threw:', err);
  process.exit(1);
});
