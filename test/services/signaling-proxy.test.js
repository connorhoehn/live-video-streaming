/**
 * Unit tests for signaling-proxy — legacy cross-pod WHEP signalling
 * forwarder (src/services/signaling-proxy.js).
 *
 * Spins a real localhost HTTP server as the upstream peer rather than
 * mocking http.request, so the test exercises the actual socket path.
 *
 * Run: node test/services/signaling-proxy.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { proxySignalingRequest } = require('../../src/services/signaling-proxy');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function makeReq({ method = 'GET', originalUrl = '/api/channels/arn:1/whep', headers = {}, body } = {}) {
  return { method, originalUrl, headers, body };
}

function makeRes() {
  const captured = {
    statusCode: 200,
    headers: {},
    body: Buffer.alloc(0),
    ended: false,
    typeValue: null,
    headersSent: false,
  };
  const res = {
    get statusCode() { return captured.statusCode; },
    status(code) { captured.statusCode = code; return res; },
    type(v) { captured.typeValue = v; captured.headers['content-type'] = v; return res; },
    setHeader(k, v) { captured.headers[k.toLowerCase()] = v; },
    send(payload) {
      captured.headersSent = true;
      captured.body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
      captured.ended = true;
      return res;
    },
    // Stream-like: signaling-proxy pipes upstream → res via res.write/end
    // when http.request returns a body.
    write(chunk) {
      captured.headersSent = true;
      captured.body = Buffer.concat([captured.body, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      return true;
    },
    end(chunk) {
      captured.headersSent = true;
      if (chunk) captured.body = Buffer.concat([captured.body, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      captured.ended = true;
      return res;
    },
    on() { return res; },
    once() { return res; },
    emit() { return res; },
    get headersSent() { return captured.headersSent; },
  };
  return { res, captured };
}

function startUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, host: '127.0.0.1' });
    });
  });
}

function stopUpstream(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------
// Tests
// ---------------------------------------------------------------

async function testCoordinationMissing() {
  const { res, captured } = makeRes();
  await proxySignalingRequest(makeReq(), res, {
    coordination: null,
    targetNodeId: 'sfu-other',
    path: '/api/channels/arn:1/whep',
  });
  assert.equal(captured.statusCode, 503);
  assert.equal(captured.typeValue, 'text/plain');
  assert.ok(/coordination unavailable/i.test(captured.body.toString()));
}

async function testCoordinationDisconnected() {
  const { res, captured } = makeRes();
  await proxySignalingRequest(makeReq(), res, {
    coordination: { isConnected: () => false, getMember: async () => null },
    targetNodeId: 'sfu-other',
    path: '/api/channels/arn:1/whep',
  });
  assert.equal(captured.statusCode, 503);
}

async function testUnknownTargetNode() {
  const { res, captured } = makeRes();
  await proxySignalingRequest(makeReq(), res, {
    coordination: { isConnected: () => true, getMember: async () => null },
    targetNodeId: 'sfu-ghost',
    path: '/api/channels/arn:1/whep',
  });
  assert.equal(captured.statusCode, 502);
  assert.ok(/sfu-ghost/.test(captured.body.toString()));
}

async function testSuccessfulProxyGet() {
  let observedReq = null;
  const upstream = await startUpstream((req, res) => {
    observedReq = {
      method: req.method,
      url: req.url,
      proxiedHeader: req.headers['x-sfu-proxied'],
      authHeader: req.headers['authorization'],
      contentTypeHeader: req.headers['content-type'],
    };
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/sdp');
    res.setHeader('Connection', 'close');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Custom', 'keep-me');
    res.end('v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n');
  });
  try {
    const { res, captured } = makeRes();
    await proxySignalingRequest(
      makeReq({
        method: 'GET',
        originalUrl: '/api/channels/arn:1/whep?direct=0',
        headers: { authorization: 'Bearer abc', 'content-type': 'application/sdp' },
      }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn:1/whep',
      }
    );
    assert.equal(captured.statusCode, 200);
    assert.equal(captured.body.toString(), 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n');
    // X-Sfu-Proxied loop guard reached the upstream
    assert.equal(observedReq.proxiedHeader, '1');
    // Authorization + Content-Type forwarded
    assert.equal(observedReq.authHeader, 'Bearer abc');
    assert.equal(observedReq.contentTypeHeader, 'application/sdp');
    // Query string preserved
    assert.equal(observedReq.url, '/api/channels/arn:1/whep?direct=0');
    // Method preserved
    assert.equal(observedReq.method, 'GET');
    // Connection / Transfer-Encoding stripped from response, others kept
    assert.equal(captured.headers['x-custom'], 'keep-me');
    assert.ok(!('connection' in captured.headers), 'connection header must be stripped');
    assert.ok(!('transfer-encoding' in captured.headers), 'transfer-encoding header must be stripped');
  } finally {
    await stopUpstream(upstream.server);
  }
}

async function testUpstreamNon200StatusPropagated() {
  const upstream = await startUpstream((_req, res) => {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain');
    res.end('no such channel');
  });
  try {
    const { res, captured } = makeRes();
    await proxySignalingRequest(
      makeReq({ method: 'GET' }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn:404/whep',
      }
    );
    assert.equal(captured.statusCode, 404);
    assert.equal(captured.body.toString(), 'no such channel');
  } finally {
    await stopUpstream(upstream.server);
  }
}

async function testUpstreamConnectionError() {
  // Bind + close to claim a port, then proxy to it — guaranteed ECONNREFUSED
  // without a flaky "pick a random unused port" dance.
  const upstream = await startUpstream(() => {});
  const deadPort = upstream.port;
  await stopUpstream(upstream.server);

  const { res, captured } = makeRes();
  await proxySignalingRequest(
    makeReq({ method: 'GET' }),
    res,
    {
      coordination: { isConnected: () => true, getMember: async () => ({ host: '127.0.0.1', port: deadPort }) },
      targetNodeId: 'sfu-dead',
      path: '/api/channels/arn:1/whep',
    }
  );
  assert.equal(captured.statusCode, 502);
}

async function testPostBodyForwardedAsString() {
  let observedBody = '';
  const upstream = await startUpstream((req, res) => {
    req.on('data', (c) => { observedBody += c.toString(); });
    req.on('end', () => {
      res.statusCode = 201;
      res.end('ok');
    });
  });
  try {
    const { res, captured } = makeRes();
    await proxySignalingRequest(
      makeReq({ method: 'POST', body: 'v=0\r\no=- raw sdp\r\n' }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn:1/whep',
      }
    );
    assert.equal(captured.statusCode, 201);
    assert.equal(observedBody, 'v=0\r\no=- raw sdp\r\n');
  } finally {
    await stopUpstream(upstream.server);
  }
}

async function testPostBodyForwardedAsBuffer() {
  let observedBody = Buffer.alloc(0);
  const upstream = await startUpstream((req, res) => {
    req.on('data', (c) => { observedBody = Buffer.concat([observedBody, c]); });
    req.on('end', () => {
      res.statusCode = 200;
      res.end('ok');
    });
  });
  try {
    const { res } = makeRes();
    const buf = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    await proxySignalingRequest(
      makeReq({ method: 'PUT', body: buf }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn:1/whep/abc',
      }
    );
    assert.deepEqual(observedBody, buf);
  } finally {
    await stopUpstream(upstream.server);
  }
}

async function testPostBodyForwardedAsJsonObject() {
  let observedBody = '';
  const upstream = await startUpstream((req, res) => {
    req.on('data', (c) => { observedBody += c.toString(); });
    req.on('end', () => {
      res.statusCode = 200;
      res.end('ok');
    });
  });
  try {
    const { res } = makeRes();
    await proxySignalingRequest(
      makeReq({ method: 'PATCH', body: { sdp: 'v=0', op: 'trickle' } }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn:1/whep/xyz',
      }
    );
    assert.deepEqual(JSON.parse(observedBody), { sdp: 'v=0', op: 'trickle' });
  } finally {
    await stopUpstream(upstream.server);
  }
}

async function testPostEmptyObjectBodyNotForwarded() {
  let observedBody = '';
  const upstream = await startUpstream((req, res) => {
    req.on('data', (c) => { observedBody += c.toString(); });
    req.on('end', () => {
      res.statusCode = 204;
      res.end();
    });
  });
  try {
    const { res, captured } = makeRes();
    await proxySignalingRequest(
      makeReq({ method: 'DELETE', body: {} }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn:1/whep/abc',
      }
    );
    assert.equal(captured.statusCode, 204);
    // Empty object → no body written
    assert.equal(observedBody, '');
  } finally {
    await stopUpstream(upstream.server);
  }
}

async function testGetMemberThrowsHandledAs500() {
  const { res, captured } = makeRes();
  await proxySignalingRequest(
    makeReq({ method: 'GET' }),
    res,
    {
      coordination: {
        isConnected: () => true,
        getMember: async () => { throw new Error('cluster lookup blew up'); },
      },
      targetNodeId: 'sfu-x',
      path: '/api/channels/arn:1/whep',
    }
  );
  assert.equal(captured.statusCode, 500);
  assert.ok(/cluster lookup blew up/.test(captured.body.toString()));
}

async function testHopIsSignedAndOwnerTrustsIt() {
  const interPodHop = require('../../src/cluster/interPodHop');
  const prevSecret = process.env.LVS_PICKOFF_SECRET;
  process.env.LVS_PICKOFF_SECRET = 'signaling-proxy-test-secret';
  let trust = null;
  let seen = null;
  const upstream = await startUpstream((req, res) => {
    // The owner pod's view: Node's IncomingMessage carries method, url
    // (path + query) and lower-case headers, which is what verify() reads.
    trust = interPodHop.verify({ method: req.method, url: req.url, headers: req.headers });
    seen = req.headers;
    res.statusCode = 201;
    res.end();
  });
  try {
    const { res, captured } = makeRes();
    await proxySignalingRequest(
      makeReq({
        method: 'POST',
        originalUrl: '/api/channels/arn%3A1/whep?direct=0',
        headers: {
          'content-type': 'application/sdp',
          'prefer-layer': 'low',
          'if-none-match': '*',
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
          // A client-supplied marker is never relayed as-is.
          'x-sfu-hop-signature': 'v1;ts=0;node=evil;sig=00',
        },
        body: 'v=0\r\n',
      }),
      res,
      {
        coordination: { isConnected: () => true, getMember: async () => ({ host: upstream.host, port: upstream.port }) },
        targetNodeId: 'sfu-owner',
        path: '/api/channels/arn%3A1/whep',
        senderNodeId: 'sfu-sender',
      }
    );
    assert.equal(captured.statusCode, 201);
    assert.equal(trust.verified, true, `owner must verify the hop, got ${trust.reason}`);
    assert.equal(trust.proxied, true);
    assert.equal(trust.sender, 'sfu-sender');
    assert.equal(seen['prefer-layer'], 'low');
    assert.equal(seen['if-none-match'], '*');
    assert.equal(seen.traceparent, '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
  } finally {
    if (prevSecret === undefined) delete process.env.LVS_PICKOFF_SECRET;
    else process.env.LVS_PICKOFF_SECRET = prevSecret;
    await stopUpstream(upstream.server);
  }
}

// ---------------------------------------------------------------
// Runner
// ---------------------------------------------------------------

(async () => {
  console.log('signaling-proxy.test.js');
  await runTest('503 when coordination missing', testCoordinationMissing);
  await runTest('503 when coordination not connected', testCoordinationDisconnected);
  await runTest('502 when target node unknown', testUnknownTargetNode);
  await runTest('proxies GET — body, headers, X-Sfu-Proxied, qs', testSuccessfulProxyGet);
  await runTest('propagates upstream non-200 status', testUpstreamNon200StatusPropagated);
  await runTest('502 on upstream connection error', testUpstreamConnectionError);
  await runTest('POST string body forwarded as-is', testPostBodyForwardedAsString);
  await runTest('PUT Buffer body forwarded as-is', testPostBodyForwardedAsBuffer);
  await runTest('PATCH object body forwarded as JSON', testPostBodyForwardedAsJsonObject);
  await runTest('DELETE empty-object body not forwarded', testPostEmptyObjectBodyNotForwarded);
  await runTest('coordination.getMember throw → 500', testGetMemberThrowsHandledAs500);
  await runTest('hop is signed so the owner trusts it; Prefer-Layer, If-None-Match, traceparent forwarded', testHopIsSignedAndOwnerTrustsIt);

  if (process.exitCode) {
    console.error('signaling-proxy.test.js — FAIL');
  } else {
    console.log('signaling-proxy.test.js — ok');
  }
})();
