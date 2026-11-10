/**
 * Integration tests for transparent WHIP/WHEP proxy via
 * ChannelRouter.proxyRequestToOwner (hub#2159 follow-up).
 *
 * Replaces the prior HTTP 421 + redirectUrl path: when a WHIP/WHEP arrives on
 * a non-owning pod, the SFU now proxies the request server-side. The browser
 * sees ONE response — never a 421, never a Location redirect header it has to
 * follow. The cluster handles routing internally.
 *
 * Validates:
 *   1. ChannelRouter.proxyRequestToOwner streams an Express req/res to an
 *      owner pod over HTTP and returns the upstream response (status,
 *      headers, body) verbatim.
 *   2. WHIP non-owner path: makeWhipHandler routes through proxyRequestToOwner
 *      and the browser sees the owner's 201 (not a 421).
 *   3. WHEP non-owner path: whepHandler routes through proxyRequestToOwner
 *      and the browser sees the owner's 201.
 *   4. WHEP non-owner WITH a local mesh-piped producer for the ARN serves
 *      locally (no proxy hop).
 *   5. Loop protection: an inbound hop marker this pod cannot verify is
 *      not proxied again (avoids ping-pong between pods).
 *   6. Upstream failures (502/504) propagate to the original client without
 *      transforming the surface (no 421, no redirect, just the error code).
 *   7. No-owner case → 503 with Retry-After (NOT 421).
 *   8. channel_forward_proxied_total metric ticks for both success and
 *      error paths.
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { Writable } = require('stream');

const ChannelRouter = require('../src/cluster/ChannelRouter');

// ── SDP fixtures ────────────────────────────────────────────────────────────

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

// ── Test doubles ────────────────────────────────────────────────────────────

function makeReq({ method = 'POST', headers = {}, body = '', params = {}, query = {}, originalUrl = '' } = {}) {
  return { method, headers, body, params, query, originalUrl };
}

// A response double that is a real Node Writable, so `up.pipe(res)` (used
// by proxyRequestToOwner to stream the upstream body back to the original
// client) works end-to-end.
function makeRes() {
  const chunks = [];
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk);
      cb();
    },
  });
  writable.statusCode = 200;
  writable.headers = {};
  writable.headersSent = false;
  Object.defineProperty(writable, 'body', {
    get() { return Buffer.concat(chunks).toString(); },
  });
  writable.setHeader = function (k, v) { this.headers[k] = v; };
  writable.set = function (k, v) { this.headers[k] = v; return this; };
  writable.type = function (t) { this.headers['Content-Type'] = t; return this; };
  writable.status = function (code) { this.statusCode = code; return this; };
  writable.send = function (b) {
    if (b != null) chunks.push(Buffer.from(typeof b === 'string' ? b : JSON.stringify(b)));
    this.headersSent = true;
    return this;
  };
  writable.json = function (obj) {
    chunks.push(Buffer.from(JSON.stringify(obj)));
    this.headersSent = true;
    return this;
  };
  // Express marks headersSent on first write/end; mirror that.
  const origWrite = writable.write.bind(writable);
  writable.write = function (chunk, enc, cb) {
    this.headersSent = true;
    return origWrite(chunk, enc, cb);
  };
  const origEnd = writable.end.bind(writable);
  writable.end = function (chunk, enc, cb) {
    this.headersSent = true;
    return origEnd(chunk, enc, cb);
  };
  return writable;
}

// Minimal in-memory ClusterManager surface. ChannelRouter only reads
// `getMembership()` (Map<nodeId, { status, metadata: { address, tags } }>).
function makeClusterManager({ members = {} } = {}) {
  const membership = new Map();
  for (const [nodeId, info] of Object.entries(members)) {
    membership.set(nodeId, {
      status: 'ALIVE',
      metadata: { address: info.host, port: 4100, tags: info.tags || {} },
      ...info,
    });
  }
  return {
    getMembership() { return membership; },
    _membership: membership,
  };
}

// ResourceRouter surface used by ChannelRouter. We only need claim/route/
// release/isLocal/getAllResources + EventEmitter for the constructor's
// observer wiring.
function makeResourceRouter({ localNodeId, ownersByResource = {} } = {}) {
  const owners = new Map(Object.entries(ownersByResource));
  const handles = new Map();
  for (const [rid, ownerNodeId] of owners) {
    handles.set(rid, { resourceId: rid, ownerNodeId, version: 1, claimedAt: Date.now() });
  }
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    isLocal(rid) { return owners.get(rid) === localNodeId; },
    async route(rid) {
      const owner = owners.get(rid);
      return owner ? { nodeId: owner, isLocal: owner === localNodeId, address: '', port: 0 } : null;
    },
    async claim(rid, opts = {}) {
      // Only succeed if not already owned by a remote.
      const existing = owners.get(rid);
      if (existing && existing !== localNodeId) {
        const err = new Error(`resource already owned by ${existing}`);
        throw err;
      }
      owners.set(rid, localNodeId);
      const handle = {
        resourceId: rid, ownerNodeId: localNodeId, version: 1, claimedAt: Date.now(),
        metadata: opts.metadata || {},
      };
      handles.set(rid, handle);
      return handle;
    },
    async release(rid) {
      owners.delete(rid);
      handles.delete(rid);
    },
    getAllResources() { return [...handles.values()]; },
    getOwnedResources() {
      return [...handles.values()].filter(h => h.ownerNodeId === localNodeId);
    },
    _owners: owners,
    _handles: handles,
  });
}

// Build a ChannelRouter with no lease store (so claim() skips the lease
// step and only consults the ResourceRouter). Suitable for in-memory tests.
function makeChannelRouter({
  nodeId = 'pod-A',
  ownersByResource = {},
  members = {},
} = {}) {
  const router = makeResourceRouter({ localNodeId: nodeId, ownersByResource });
  const clusterManager = makeClusterManager({ members });
  const cluster = { router, clusterManager };
  return new ChannelRouter({
    cluster,
    nodeId,
    browserUrl: 'http://localhost:3001',
    iceTcpAddress: 'localhost:40001',
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
  });
}

// Spin up a real HTTP server on an ephemeral port and return { port, close,
// requests }. The handler echoes its request as JSON so the test can assert
// the proxy forwarded the body + headers verbatim. Tests can override the
// handler to simulate failure modes.
function makeUpstream(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        const entry = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        };
        requests.push(entry);
        if (handler) handler(req, res, entry);
        else {
          res.writeHead(201, { 'Content-Type': 'application/sdp', 'Location': '/api/channels/x/whip/owner-transport-1' });
          res.end('v=0\nupstream-response\n');
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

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

// 1. The primitive: proxyRequestToOwner streams req → upstream → res.
async function testProxyHopVerbatim() {
  const arn = 'arn:test:proxy-hop';
  const resourceId = `channels:${arn}`;
  const upstream = await makeUpstream();
  process.env.PORT = String(upstream.port); // ChannelRouter reads PORT for HTTP API port

  const router = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: {
      'pod-A': { host: '127.0.0.1' },
      'pod-B': { host: '127.0.0.1' },
    },
  });

  const req = makeReq({
    method: 'POST',
    headers: {
      'content-type': 'application/sdp',
      'authorization': 'Bearer test-key',
      'idempotency-key': 'idem-1',
      'if-none-match': '*',
      'prefer-layer': 'spatial=0',
      'traceparent': '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      'connection': 'keep-alive',
    },
    body: VALID_WHIP_OFFER,
    originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
  });
  const res = makeRes();

  await router.proxyRequestToOwner(arn, req, res);

  assert.strictEqual(res.statusCode, 201, 'should mirror upstream 201');
  assert.strictEqual(res.headers['content-type'], 'application/sdp', 'should mirror upstream content-type');
  assert.ok(/upstream-response/.test(res.body), 'should mirror upstream body');

  assert.strictEqual(upstream.requests.length, 1, 'upstream should receive exactly one request');
  const got = upstream.requests[0];
  assert.strictEqual(got.method, 'POST', 'method preserved');
  assert.strictEqual(got.headers['x-sfu-proxied'], '1', 'loop-protection header stamped');
  assert.strictEqual(got.headers['authorization'], 'Bearer test-key', 'authorization forwarded');
  assert.strictEqual(got.headers['idempotency-key'], 'idem-1', 'idempotency-key forwarded');
  // Same allowlist as /api/proxy (constants.FORWARDED_REQUEST_HEADERS).
  assert.strictEqual(got.headers['if-none-match'], '*', 'if-none-match forwarded');
  assert.strictEqual(got.headers['prefer-layer'], 'spatial=0', 'prefer-layer forwarded');
  assert.strictEqual(got.headers['traceparent'], '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', 'traceparent forwarded');
  assert.ok(got.body.includes('v=0'), 'body forwarded');

  await upstream.close();
}

// 2. Failure modes: 503 when no owner, 502/504 propagated.
async function testNoOwnerReturns503NotRedirect() {
  const arn = 'arn:test:no-owner';
  const router = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: {},
    members: { 'pod-A': { host: '127.0.0.1' } },
  });
  const req = makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: VALID_WHIP_OFFER,
    originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
  });
  const res = makeRes();
  await router.proxyRequestToOwner(arn, req, res);
  assert.strictEqual(res.statusCode, 503, 'no owner → 503 (NOT 421)');
  assert.ok(!res.headers.Location, 'no redirect header (NOT a redirect)');
}

async function testUpstreamErrorPropagates() {
  const arn = 'arn:test:upstream-err';
  const resourceId = `channels:${arn}`;
  const upstream = await makeUpstream((req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('upstream blew up');
  });
  process.env.PORT = String(upstream.port);

  const router = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: { 'pod-A': { host: '127.0.0.1' }, 'pod-B': { host: '127.0.0.1' } },
  });
  const req = makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: VALID_WHIP_OFFER,
    originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
  });
  const res = makeRes();
  await router.proxyRequestToOwner(arn, req, res);
  // Upstream's 500 should be visible to the client unchanged.
  assert.strictEqual(res.statusCode, 500, 'upstream 500 propagates verbatim');
  assert.ok(/upstream blew up/.test(res.body), 'upstream body propagates verbatim');
  assert.ok(!res.headers.Location, 'still no redirect header');
  await upstream.close();
}

// 3. WHIP handler integration — non-owner gets proxied transparently.
function buildMinimalWhipDeps(channelRouter, arn) {
  // The proxy path returns before we need a working mediasoup stack — the
  // ownership gate exits the handler when claim() reports owned:false.
  return {
    channelStore: {
      async get(a) { return a === arn ? { arn, streamKey: 'pub-key' } : null; },
      async resolveByKey(k) { return k === 'pub-key' ? { arn, streamKey: 'pub-key' } : null; },
    },
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map() },
    channelRouter,
  };
}

async function testWhipHandlerProxiesNonOwner() {
  const arn = 'arn:test:whip-proxy';
  const resourceId = `channels:${arn}`;
  const upstream = await makeUpstream((req, res) => {
    res.writeHead(201, {
      'Content-Type': 'application/sdp',
      'Location': `/api/channels/${encodeURIComponent(arn)}/whip/owner-transport-42`,
      'X-SFU-Node': 'pod-B',
    });
    res.end('v=0\nowner-answer\n');
  });
  process.env.PORT = String(upstream.port);

  const channelRouter = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: { 'pod-A': { host: '127.0.0.1' }, 'pod-B': { host: '127.0.0.1' } },
  });

  const deps = buildMinimalWhipDeps(channelRouter, arn);
  const { makeWhipHandler } = require('../src/api/channels');
  const [whipAuth, whipPost] = makeWhipHandler(deps);

  // Admin-token bypass so we don't need the streamKey auth dance.
  const oldAdmin = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'admin';
  try {
    const req = makeReq({
      method: 'POST',
      headers: { authorization: 'Bearer admin', 'content-type': 'application/sdp' },
      params: { arn: encodeURIComponent(arn) },
      body: VALID_WHIP_OFFER,
      originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
    });
    const res = makeRes();
    let nextCalled = false;
    await whipAuth(req, res, () => { nextCalled = true; });
    assert.ok(nextCalled, 'admin auth should pass through');
    await whipPost(req, res);
    assert.strictEqual(res.statusCode, 201, 'browser sees owner 201 — NOT a 421');
    assert.ok(/owner-answer/.test(res.body), 'browser sees owner SDP body');
    assert.ok(/owner-transport-42/.test(res.headers['location'] || ''), 'browser sees owner Location header');
    assert.strictEqual(upstream.requests.length, 1, 'exactly one upstream hop');
    assert.strictEqual(upstream.requests[0].headers['x-sfu-proxied'], '1');
  } finally {
    if (oldAdmin === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = oldAdmin;
  }
  await upstream.close();
}

// 4. WHEP handler integration — non-owner WITHOUT piped producer proxies.
async function testWhepHandlerProxiesNonOwner() {
  const arn = 'arn:test:whep-proxy';
  const resourceId = `channels:${arn}`;
  const upstream = await makeUpstream((req, res) => {
    res.writeHead(201, {
      'Content-Type': 'application/sdp',
      'Location': `/api/channels/${encodeURIComponent(arn)}/whep/owner-consumer-7`,
      'X-SFU-Node': 'pod-B',
      'ETag': '"owner-etag"',
    });
    res.end('v=0\nowner-whep-answer\n');
  });
  process.env.PORT = String(upstream.port);

  const channelRouter = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: { 'pod-A': { host: '127.0.0.1' }, 'pod-B': { host: '127.0.0.1' } },
  });

  // The channel exists in the local channelStore so we get past the 404
  // guard, but ownership is on pod-B → proxy fires.
  const deps = {
    channelStore: {
      async get(a) { return a === arn ? { arn } : null; },
    },
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map() },
    router: { rtpCapabilities: {} },
    channelRouter,
    // No meshPipeManager → no piped producer → proxy fires.
  };

  // WHEP_REQUIRE_AUTH off so auth is a noop next().
  const flags = require('../src/config/flags');
  const origAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')(deps);
    const req = makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      params: { arn: encodeURIComponent(arn) },
      body: VALID_WHEP_OFFER,
      originalUrl: `/api/channels/${encodeURIComponent(arn)}/whep`,
    });
    const res = makeRes();
    let nextCalled = false;
    await authMw(req, res, () => { nextCalled = true; });
    assert.ok(nextCalled, 'auth should pass through');
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201, 'browser sees owner 201 (not 421)');
    assert.ok(/owner-whep-answer/.test(res.body), 'browser sees owner SDP body');
    assert.ok(/owner-consumer-7/.test(res.headers['location'] || ''), 'browser sees owner Location');
    assert.strictEqual(upstream.requests.length, 1, 'exactly one upstream hop');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origAuth;
  }
  await upstream.close();
}

// 5. WHEP non-owner WITH a mesh-piped producer → serve locally (no proxy).
async function testWhepServesLocallyWithPipedProducer() {
  const arn = 'arn:test:whep-piped';
  const resourceId = `channels:${arn}`;

  // Upstream that fails the test if hit — we should NOT proxy here.
  const upstream = await makeUpstream((req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('should not be hit');
  });
  process.env.PORT = String(upstream.port);

  const channelRouter = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: { 'pod-A': { host: '127.0.0.1' }, 'pod-B': { host: '127.0.0.1' } },
  });

  // meshPipeManager carries a piped producer for `arn` — that means we
  // already have a local fan-out copy and don't need to proxy.
  const pipedProducers = new Map([
    ['piped-vid-1', { roomId: arn, kind: 'video', participantId: 'pub-piped' }],
  ]);
  const meshPipeManager = { pipedProducers };

  // Minimal mediasoup-shaped stubs so the local WHEP serve path completes.
  const observerHandlers = { dtlsstatechange: [], close: [] };
  const observer = {
    on(ev, fn) { (observerHandlers[ev] = observerHandlers[ev] || []).push(fn); },
    once(ev, fn) { (observerHandlers[ev] = observerHandlers[ev] || []).push(fn); },
  };
  const transports = new Map();
  const transportManager = {
    transports,
    async createConsumerTransport({ roomId, participantId }) {
      const id = 'consumer-transport-1';
      const t = {
        id, roomId, participantId, connected: false,
        iceParameters: { usernameFragment: 'whep', password: 'whep-pwd-1234567890' },
        iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 30000, type: 'host' }],
        dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'DD:EE:FF' }] },
        transport: { id, observer, dtlsState: 'new', close: () => {} },
      };
      transports.set(id, t);
      return t;
    },
    async connectTransport(id) {
      const t = transports.get(id);
      if (t) t.connected = true;
    },
    canConsume() { return true; },
    async createConsumer(_id, { producerId }) {
      return {
        consumer: {
          id: 'consumer-1', producerId, paused: false,
          kind: producerId.includes('audio') ? 'audio' : 'video',
          rtpParameters: {
            mid: '0',
            codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
            headerExtensions: [], encodings: [{ ssrc: 5000 }],
            rtcp: { cname: 'whep', reducedSize: true },
          },
          requestKeyFrame() {}, close() {},
        },
      };
    },
    getProducer: (id) => ({ id, closed: false }),
    getTransportForProducer: () => ({ transport: { dtlsState: 'connected' } }),
  };

  const deps = {
    channelStore: { async get(a) { return a === arn ? { arn } : null; } },
    roomManager: { getRoom: () => null },
    transportManager,
    meshPipeManager,
    router: { rtpCapabilities: { codecs: [], headerExtensions: [] } },
    channelRouter,
  };

  const flags = require('../src/config/flags');
  const origAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;
  try {
    const [authMw, handler] = require('../src/api/channels/whep')(deps);
    const req = makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      params: { arn: encodeURIComponent(arn) },
      body: VALID_WHEP_OFFER,
      originalUrl: `/api/channels/${encodeURIComponent(arn)}/whep`,
    });
    const res = makeRes();
    await authMw(req, res, () => {});
    await handler(req, res);
    assert.strictEqual(res.statusCode, 201, 'WHEP served locally from piped producer');
    assert.strictEqual(upstream.requests.length, 0, 'upstream should NOT have been hit');
  } finally {
    flags.WHEP_REQUIRE_AUTH = origAuth;
  }
  await upstream.close();
}

// 6. Loop protection: an inbound hop marker this pod cannot verify (no
//    LVS_PICKOFF_SECRET here) is never forwarded again — the request is
//    answered locally (503 on a non-owner) instead of bouncing between pods.
//    Signed hops are covered in test/inter-pod-hop-trust.test.js.
async function testProxyLoopProtection() {
  const arn = 'arn:test:loop-guard';
  const resourceId = `channels:${arn}`;

  // Upstream that ALSO would proxy, but we should never get there because
  // the inbound carries X-Sfu-Proxied: 1 → handle locally.
  const upstream = await makeUpstream();
  process.env.PORT = String(upstream.port);

  const channelRouter = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: { 'pod-A': { host: '127.0.0.1' }, 'pod-B': { host: '127.0.0.1' } },
  });

  const deps = buildMinimalWhipDeps(channelRouter, arn);
  const { makeWhipHandler } = require('../src/api/channels');
  const [whipAuth, whipPost] = makeWhipHandler(deps);

  const oldAdmin = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'admin';
  try {
    const req = makeReq({
      method: 'POST',
      headers: {
        authorization: 'Bearer admin',
        'content-type': 'application/sdp',
        'x-sfu-proxied': '1', // loop guard — we're already a proxy hop
      },
      params: { arn: encodeURIComponent(arn) },
      // Invalid SDP so the handler exits early at 415 instead of trying
      // to spin up a real mediasoup transport. Either way, we DON'T want
      // it to proxy again.
      body: 'not-an-sdp',
      originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
    });
    const res = makeRes();
    await whipAuth(req, res, () => {});
    await whipPost(req, res);
    // Whatever the local handler returns is fine; the assertion is that we
    // did NOT hit the upstream (no recursive proxy hop).
    assert.strictEqual(upstream.requests.length, 0, 'an unverified hop must not be proxied again');
    // And we did NOT return a 421 (we never do — the proxy is invisible
    // OR the local handler runs).
    assert.notStrictEqual(res.statusCode, 421, 'never 421 — proxy hop bypassed via loop guard');
  } finally {
    if (oldAdmin === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = oldAdmin;
  }
  await upstream.close();
}

// 7. channel_forward_proxied_total metric ticks on success + error.
async function testMetricIncrements() {
  const m = require('../src/observability/cluster-metrics');
  assert.ok(m.channelForwardProxiedTotal, 'metric is exported');

  // Initial values (touched to 0 in module init).
  const before = await m.channelForwardProxiedTotal.get();
  const findValue = (snapshot, labels) => {
    const v = snapshot.values.find((x) =>
      x.labels.kind === labels.kind && x.labels.status === labels.status);
    return v ? v.value : 0;
  };
  const whipSuccessBefore = findValue(before, { kind: 'whip', status: 'success' });
  const whipErrorBefore = findValue(before, { kind: 'whip', status: 'error' });

  // Success path
  const arn = 'arn:test:metric-success';
  const resourceId = `channels:${arn}`;
  const upstream = await makeUpstream();
  process.env.PORT = String(upstream.port);
  const router = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: { [resourceId]: 'pod-B' },
    members: { 'pod-A': { host: '127.0.0.1' }, 'pod-B': { host: '127.0.0.1' } },
  });
  await router.proxyRequestToOwner(arn, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: VALID_WHIP_OFFER,
    originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
  }), makeRes());
  await upstream.close();

  // Error path (no owner)
  const arn2 = 'arn:test:metric-error';
  const router2 = makeChannelRouter({
    nodeId: 'pod-A',
    ownersByResource: {},
    members: { 'pod-A': { host: '127.0.0.1' } },
  });
  await router2.proxyRequestToOwner(arn2, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: VALID_WHIP_OFFER,
    originalUrl: `/api/channels/${encodeURIComponent(arn2)}/whip`,
  }), makeRes());

  const after = await m.channelForwardProxiedTotal.get();
  const whipSuccessAfter = findValue(after, { kind: 'whip', status: 'success' });
  const whipErrorAfter = findValue(after, { kind: 'whip', status: 'error' });
  assert.ok(whipSuccessAfter > whipSuccessBefore,
    'kind=whip,status=success should have ticked');
  assert.ok(whipErrorAfter > whipErrorBefore,
    'kind=whip,status=error should have ticked');
}

// ── Runner ──────────────────────────────────────────────────────────────────

async function main() {
  console.log('Running ChannelRouter proxy + WHIP/WHEP transparent-forwarding tests...');
  // Sequential — these tests share `process.env.PORT` to point ChannelRouter
  // at the per-test upstream HTTP server; running in parallel would let one
  // test's upstream port leak into another's proxy attempt.
  const tests = [
    ['proxyRequestToOwner streams req/res verbatim to owner pod', testProxyHopVerbatim],
    ['proxy with no known owner → 503 (NOT 421 / redirect)', testNoOwnerReturns503NotRedirect],
    ['upstream 5xx propagates verbatim — no transformation', testUpstreamErrorPropagates],
    ['WHIP non-owner: browser sees owner 201, never 421', testWhipHandlerProxiesNonOwner],
    ['WHEP non-owner without piped producer: proxies to owner', testWhepHandlerProxiesNonOwner],
    ['WHEP non-owner WITH piped producer: served locally, no proxy', testWhepServesLocallyWithPipedProducer],
    ['unverified X-Sfu-Proxied hop is not proxied again', testProxyLoopProtection],
    ['channel_forward_proxied_total metric ticks on success + error', testMetricIncrements],
  ];
  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed += 1;
  }
  const total = tests.length;
  if (passed < total) {
    console.error(`\n${passed}/${total} passed — FAILURES present`);
    process.exit(1);
  }
  console.log(`\n${passed}/${total} passed`);
}

main().catch((e) => {
  console.error('runner threw', e);
  process.exit(1);
});
