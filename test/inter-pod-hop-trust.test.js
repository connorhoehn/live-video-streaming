'use strict';
/**
 * Inter-pod hop markers (`X-Sfu-Proxied`, `X-Sfu-Placement-Hop`) skip the
 * channel-ownership claim on the receiving pod, so they are honoured only
 * when a peer signed them (src/cluster/interPodHop.js). A client that sets
 * them itself must not get a publish on a non-owner pod without a fencing
 * token.
 *
 * Run: node --test test/inter-pod-hop-trust.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');

const interPodHop = require('../src/cluster/interPodHop');
const ChannelRouter = require('../src/cluster/ChannelRouter');

const SECRET = 'inter-pod-hop-test-secret';
const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };

function withSecret(value) {
  if (value === undefined) delete process.env.LVS_PICKOFF_SECRET;
  else process.env.LVS_PICKOFF_SECRET = value;
}

function inbound({ method = 'POST', path = '/api/channels/a/whip', headers = {} } = {}) {
  return { method, originalUrl: path, headers };
}

function lower(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

function makeRes() {
  const chunks = [];
  const w = new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } });
  w.statusCode = 200;
  w.headers = {};
  w.headersSent = false;
  Object.defineProperty(w, 'body', { get() { return Buffer.concat(chunks).toString(); } });
  w.setHeader = function (k, v) { this.headers[k.toLowerCase()] = v; };
  w.set = function (k, v) { this.headers[k.toLowerCase()] = v; return this; };
  w.type = function () { return this; };
  w.status = function (c) { this.statusCode = c; return this; };
  w.send = function (b) { if (b != null) chunks.push(Buffer.from(String(b))); this.headersSent = true; return this; };
  w.json = function (o) { chunks.push(Buffer.from(JSON.stringify(o))); this.headersSent = true; return this; };
  const end = w.end.bind(w);
  w.end = function (...a) { this.headersSent = true; return end(...a); };
  return w;
}

function makeUpstream() {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(201, { 'Content-Type': 'application/sdp', Location: '/api/channels/x/whip/owner-t' });
        res.end('v=0\nowner-answer\n');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port, requests, close: () => new Promise((r) => server.close(r)),
    }));
  });
}

function makeChannelRouter({ nodeId = 'pod-A', owner = 'pod-B', arn, members }) {
  const owners = new Map([[`channels:${arn}`, owner]]);
  const router = Object.assign(new EventEmitter(), {
    isLocal: (rid) => owners.get(rid) === nodeId,
    async route(rid) { const o = owners.get(rid); return o ? { nodeId: o } : null; },
    async claim(rid) {
      const o = owners.get(rid);
      if (o && o !== nodeId) throw new Error(`owned by ${o}`);
      owners.set(rid, nodeId);
      return { resourceId: rid, ownerNodeId: nodeId, version: 1 };
    },
    async release(rid) { owners.delete(rid); },
    getAllResources: () => [],
    getOwnedResources: () => [],
  });
  const membership = new Map();
  for (const [id, info] of Object.entries(members)) membership.set(id, { status: 'ALIVE', metadata: info });
  return new ChannelRouter({
    cluster: { router, clusterManager: { getMembership: () => membership } },
    nodeId,
    browserUrl: 'http://localhost:3001',
    iceTcpAddress: 'localhost:40001',
    logger: silent,
  });
}

describe('interPodHop signatures', () => {
  beforeEach(() => withSecret(SECRET));
  afterEach(() => withSecret(undefined));

  it('verifies a signed proxy hop for the same method and path', () => {
    const headers = interPodHop.signHeaders({ method: 'POST', path: '/api/channels/a/whip?x=1', proxied: true, senderNodeId: 'pod-A' });
    const v = interPodHop.verify(inbound({ path: '/api/channels/a/whip?x=1', headers: lower(headers) }));
    assert.equal(v.verified, true);
    assert.equal(v.proxied, true);
    assert.equal(v.sender, 'pod-A');
  });

  it('carries a signed placement hop count without the proxied marker', () => {
    const headers = interPodHop.signHeaders({ method: 'POST', path: '/p', placementHop: 1, senderNodeId: 'pod-A' });
    assert.equal(headers['X-Sfu-Proxied'], undefined);
    const v = interPodHop.verify(inbound({ path: '/p', headers: lower(headers) }));
    assert.equal(v.verified, true);
    assert.equal(v.proxied, false);
    assert.equal(v.placementHop, 1);
  });

  it('ignores a client-set marker with no signature', () => {
    const v = interPodHop.verify(inbound({ headers: { 'x-sfu-proxied': '1', 'x-sfu-placement-hop': '1' } }));
    assert.equal(v.marked, true);
    assert.equal(v.verified, false);
    assert.equal(v.proxied, false);
    assert.equal(v.placementHop, 0);
  });

  it('rejects a signature replayed against another path, method or hop count', () => {
    const signed = lower(interPodHop.signHeaders({ method: 'POST', path: '/api/channels/a/whip', proxied: true, senderNodeId: 'pod-A' }));
    assert.equal(interPodHop.verify(inbound({ path: '/api/channels/b/whip', headers: signed })).verified, false);
    assert.equal(interPodHop.verify(inbound({ method: 'DELETE', headers: signed })).verified, false);
    assert.equal(interPodHop.verify(inbound({ headers: { ...signed, 'x-sfu-placement-hop': '1' } })).verified, false);
    const unproxied = { ...signed };
    delete unproxied['x-sfu-proxied'];
    assert.equal(interPodHop.verify(inbound({ headers: unproxied })).verified, false);
  });

  it('rejects a stale signature', () => {
    const old = Date.now() - interPodHop.MAX_SKEW_MS - 1000;
    const headers = lower(interPodHop.signHeaders({ method: 'POST', path: '/p', proxied: true, now: old }));
    const v = interPodHop.verify(inbound({ path: '/p', headers }));
    assert.equal(v.verified, false);
    assert.equal(v.reason, 'stale');
  });

  it('rejects a signature made with another secret', () => {
    const headers = lower(interPodHop.signHeaders({ method: 'POST', path: '/p', proxied: true }));
    withSecret('a-different-secret');
    assert.equal(interPodHop.verify(inbound({ path: '/p', headers })).verified, false);
  });

  it('without a secret, signs nothing and trusts nothing', () => {
    withSecret(undefined);
    assert.equal(interPodHop.canSign(), false);
    const headers = interPodHop.signHeaders({ method: 'POST', path: '/p', proxied: true });
    assert.deepEqual(headers, { 'X-Sfu-Proxied': '1' });
    assert.equal(interPodHop.verify(inbound({ path: '/p', headers: lower(headers) })).proxied, false);
  });
});

describe('ChannelRouter proxy hops', () => {
  let upstream;
  beforeEach(async () => { upstream = await makeUpstream(); process.env.PORT = String(upstream.port); withSecret(SECRET); });
  afterEach(async () => { withSecret(undefined); await upstream.close(); });

  it('signs the owner proxy hop so the owner can verify it', async () => {
    const arn = 'arn:test:signed-owner-hop';
    const cr = makeChannelRouter({ arn, members: { 'pod-A': { address: '127.0.0.1' }, 'pod-B': { address: '127.0.0.1' } } });
    const path = `/api/channels/${encodeURIComponent(arn)}/whip`;
    await cr.proxyRequestToOwner(arn, { method: 'POST', originalUrl: path, headers: { 'content-type': 'application/sdp' }, body: 'v=0' }, makeRes());
    assert.equal(upstream.requests.length, 1);
    const seen = upstream.requests[0];
    const v = interPodHop.verify({ method: seen.method, originalUrl: seen.url, headers: seen.headers });
    assert.equal(v.verified, true);
    assert.equal(v.proxied, true);
    assert.equal(v.sender, 'pod-A');
  });

  it('signs a placement redirect hop with its hop count and no proxied marker', async () => {
    const arn = 'arn:test:signed-placement-hop';
    const cr = makeChannelRouter({ arn, members: { 'pod-A': { address: '127.0.0.1' }, 'pod-C': { address: '127.0.0.1' } } });
    const path = `/api/channels/${encodeURIComponent(arn)}/whip`;
    await cr.proxyRequestToOwner(arn, { method: 'POST', originalUrl: path, headers: {}, body: 'v=0' }, makeRes(), {
      overrideTarget: 'pod-C', extraHeaders: { 'X-Sfu-Placement-Hop': '1' },
    });
    const seen = upstream.requests[0];
    assert.equal(seen.headers['x-sfu-proxied'], undefined);
    const v = interPodHop.verify({ method: seen.method, originalUrl: seen.url, headers: seen.headers });
    assert.equal(v.verified, true);
    assert.equal(v.placementHop, 1);
  });
});

describe('ChannelRouter owner address', () => {
  it('returns null for a peer whose membership has no address instead of this pod\'s address', () => {
    process.env.POD_IP = '10.9.9.9';
    try {
      const cr = makeChannelRouter({ arn: 'arn:x', members: { 'pod-A': {}, 'pod-B': {} } });
      assert.equal(cr.getOwnerHttpAddress('pod-B'), null);
      assert.equal(cr.getOwnerHttpAddress('pod-A').host, '10.9.9.9', 'this pod may still fall back to its own address');
    } finally {
      delete process.env.POD_IP;
    }
  });

  it('answers 503 + Retry-After when the owner has no address yet', async () => {
    const arn = 'arn:test:owner-no-address';
    const cr = makeChannelRouter({ arn, members: { 'pod-A': { address: '127.0.0.1' }, 'pod-B': {} } });
    const res = makeRes();
    await cr.proxyRequestToOwner(arn, { method: 'POST', originalUrl: '/x', headers: {}, body: 'v=0' }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['retry-after'], '1');
  });
});

describe('WHIP on a non-owner pod with hop markers', () => {
  const arn = 'arn:test:whip-hop-trust';
  const OFFER = 'not-an-sdp'; // the local path exits at 415 before any media work
  let upstream;
  let claims;

  function deps(channelRouter) {
    const origClaim = channelRouter.claim.bind(channelRouter);
    channelRouter.claim = (a, o) => { claims.push(o); return origClaim(a, o); };
    return {
      channelStore: { async get(a) { return a === arn ? { arn } : null; }, async resolveByKey() { return null; } },
      roomManager: { getRoom: () => null },
      transportManager: { transports: new Map() },
      channelRouter,
    };
  }

  async function post(headers) {
    const { makeWhipHandler } = require('../src/api/channels');
    const cr = makeChannelRouter({ arn, members: { 'pod-A': { address: '127.0.0.1' }, 'pod-B': { address: '127.0.0.1' } } });
    const [whipAuth, whipPost] = makeWhipHandler(deps(cr));
    const req = {
      method: 'POST',
      headers: { authorization: 'Bearer hop-admin', 'content-type': 'application/sdp', ...headers },
      params: { arn: encodeURIComponent(arn) },
      query: {},
      body: OFFER,
      originalUrl: `/api/channels/${encodeURIComponent(arn)}/whip`,
    };
    const res = makeRes();
    await whipAuth(req, res, () => {});
    await whipPost(req, res);
    return res;
  }

  beforeEach(async () => {
    claims = [];
    upstream = await makeUpstream();
    process.env.PORT = String(upstream.port);
    process.env.ADMIN_TOKEN = 'hop-admin';
  });
  afterEach(async () => {
    withSecret(undefined);
    delete process.env.ADMIN_TOKEN;
    await upstream.close();
  });

  it('a client-set X-Sfu-Proxied is not served locally; with a secret it is routed to the owner, signed', async () => {
    withSecret(SECRET);
    const res = await post({ 'x-sfu-proxied': '1' });
    assert.equal(claims.length, 1, 'the ownership claim ran');
    assert.equal(upstream.requests.length, 1, 'routed to the owner');
    assert.equal(res.statusCode, 201);
    const seen = upstream.requests[0];
    assert.equal(interPodHop.verify({ method: seen.method, originalUrl: seen.url, headers: seen.headers }).verified, true);
  });

  it('a client-set X-Sfu-Proxied without a secret is refused with 503, not served and not forwarded', async () => {
    const res = await post({ 'x-sfu-proxied': '1' });
    assert.equal(claims.length, 1, 'the ownership claim ran');
    assert.equal(upstream.requests.length, 0, 'no second unsigned hop');
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['retry-after'], '1');
  });

  it('a client-set placement hop does not skip the placement step', async () => {
    withSecret(SECRET);
    await post({ 'x-sfu-placement-hop': '1' });
    assert.equal(claims[0].hopCount, 0);
  });

  it('a peer-signed proxy hop is served locally without claiming', async () => {
    withSecret(SECRET);
    const path = `/api/channels/${encodeURIComponent(arn)}/whip`;
    const signed = lower(interPodHop.signHeaders({ method: 'POST', path, proxied: true, senderNodeId: 'pod-B' }));
    const res = await post(signed);
    assert.equal(claims.length, 0, 'claim skipped for a verified hop');
    assert.equal(upstream.requests.length, 0);
    assert.equal(res.statusCode, 415, 'handled locally');
  });
});

describe('api/proxy forwarding', () => {
  const originalRequest = http.request;
  let captured;
  beforeEach(() => {
    captured = null;
    http.request = (opts, cb) => {
      captured = opts;
      const up = new EventEmitter();
      up.write = () => {};
      up.end = () => setImmediate(() => {
        const r = new EventEmitter();
        r.statusCode = 200; r.headers = {}; r.pipe = (d) => d.end && d.end();
        cb(r);
      });
      up.destroy = () => {};
      return up;
    };
    withSecret(SECRET);
  });
  afterEach(() => { http.request = originalRequest; withSecret(undefined); });

  function handler(ownerNodeId) {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    return require('../src/api/proxy.js')({
      coordination: {
        isConnected: () => true,
        async getMember(id) { return { id, host: '10.0.0.2', port: 3001 }; },
        async routeChannel() { return ownerNodeId ? { nodeId: ownerNodeId } : null; },
      },
    });
  }

  const res = () => ({ status() { return this; }, setHeader() {}, json() { return this; }, end() {}, write() {}, headersSent: false });

  it('forwards conditional, idempotency and trace headers but never client hop markers', async () => {
    await handler('sfu-2')({
      method: 'PATCH',
      params: { nodeId: 'sfu-2' },
      originalUrl: '/api/proxy/sfu-2/api/channels/arn%3Ax/whep/t1',
      headers: {
        'content-type': 'application/sdp', 'if-match': '"etag-1"', 'if-none-match': '*', 'idempotency-key': 'k1',
        traceparent: '00-abc-def-01', 'prefer-layer': 'spatial=0', connection: 'keep-alive', 'transfer-encoding': 'chunked',
        'x-sfu-placement-hop': '1', 'x-sfu-hop-signature': 'v1;ts=1;node=x;sig=00',
      },
      body: 'a=ice-ufrag:x',
    }, res());
    const h = lower(captured.headers);
    assert.equal(h['if-match'], '"etag-1"');
    assert.equal(h['if-none-match'], '*');
    assert.equal(h['idempotency-key'], 'k1');
    assert.equal(h.traceparent, '00-abc-def-01');
    assert.equal(h['prefer-layer'], 'spatial=0');
    assert.equal(h.connection, undefined);
    assert.equal(h['transfer-encoding'], undefined);
    assert.equal(h['x-sfu-placement-hop'], undefined);
    // Signed by this pod (the target owns the channel), not the client's value.
    assert.notEqual(h['x-sfu-hop-signature'], 'v1;ts=1;node=x;sig=00');
    assert.equal(interPodHop.verify({ method: 'PATCH', originalUrl: captured.path, headers: h }).proxied, true);
  });

  it('does not vouch for a hop to a node that does not own the channel', async () => {
    await handler('sfu-1')({
      method: 'POST', params: { nodeId: 'sfu-2' },
      originalUrl: '/api/proxy/sfu-2/api/channels/arn%3Ax/whip',
      headers: { 'content-type': 'application/sdp', 'x-sfu-proxied': '1' }, body: 'v=0',
    }, res());
    const h = lower(captured.headers);
    assert.equal(h['x-sfu-proxied'], undefined);
    assert.equal(h['x-sfu-hop-signature'], undefined);
  });
});
