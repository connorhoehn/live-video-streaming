/**
 * Unit tests for src/api/proxy.js — cluster routing middleware.
 *
 * Validates:
 *   1. Happy path: proxy GET/POST/PUT to valid node
 *   2. 503 when coordination unavailable
 *   3. 404 for unknown nodeId
 *   4. 504 on upstream timeout
 *   5. 502 on upstream connection error
 *   6. Body forwarding for POST/PUT/PATCH (JSON, raw, Buffer)
 *   7. Header forwarding (Content-Type, Authorization, Range); no unvouched X-Sfu-Proxied
 *   8. Query string preservation
 *   9. Hop-by-hop header filtering (connection, transfer-encoding)
 *
 * hub#932
 */

const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    setHeader(k, v) { headers[k] = v; },
    getHeader(k) { return headers[k]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
    write(chunk) { /* pipe support */ },
    end() { this.headersSent = true; },
  };
  return res;
}

function makeReq({ method = 'GET', params = {}, originalUrl = '', headers = {}, body = null } = {}) {
  return { method, params, originalUrl, headers, body };
}

function mockCoordination({ connected = true, member = null } = {}) {
  return {
    isConnected() { return connected; },
    async getMember(nodeId) { return member; },
  };
}

function mockHttpRequest({ statusCode = 200, upstreamHeaders = {}, upstreamBody = '', error = null, timeout = false } = {}) {
  return function mockedRequest(opts, callback) {
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      if (timeout) {
        setImmediate(() => req.emit('timeout'));
        return;
      }
      if (error) {
        setImmediate(() => req.emit('error', error));
        return;
      }
      const upRes = new EventEmitter();
      upRes.statusCode = statusCode;
      upRes.headers = upstreamHeaders;
      upRes.pipe = (dest) => {
        dest.write(upstreamBody);
        dest.end();
      };
      setImmediate(() => callback(upRes));
    };
    req.destroy = () => {};
    req.on = EventEmitter.prototype.on;
    return req;
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

// Helper: wait for async http callback to complete
const waitForAsync = () => new Promise(resolve => setImmediate(resolve));

async function run() {
  const originalHttpRequest = http.request;

  console.log('  ✓ returns 503 when coordination unavailable');
  {
    const coordination = mockCoordination({ connected: false });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    const req = makeReq({ params: { nodeId: 'sfu1' } });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, { error: 'cluster coordination unavailable' });
  }

  console.log('  ✓ returns 404 for unknown nodeId');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({ connected: true, member: null });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    const req = makeReq({ params: { nodeId: 'unknown-node' } });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(res.body, { error: 'unknown node unknown-node' });
  }

  console.log('  ✓ proxies GET to valid node with 200');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    http.request = mockHttpRequest({
      statusCode: 200,
      upstreamHeaders: { 'content-type': 'application/json' },
      upstreamBody: '{"status":"ok"}',
    });
    const req = makeReq({ params: { nodeId: 'sfu1', 0: 'api/health' }, originalUrl: '/api/proxy/sfu1/api/health' });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    // Wait for async callback to complete
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.getHeader('content-type'), 'application/json');
    http.request = originalHttpRequest;
  }

  console.log('  ✓ forwards query string from originalUrl');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedOpts = null;
    http.request = function (opts, callback) {
      capturedOpts = opts;
      return mockHttpRequest({ statusCode: 200 })(opts, callback);
    };
    const req = makeReq({
      params: { nodeId: 'sfu1', 0: 'api/channels' },
      originalUrl: '/api/proxy/sfu1/api/channels?limit=10&offset=20',
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    await waitForAsync();
    assert.strictEqual(capturedOpts.path, '/api/channels?limit=10&offset=20');
    http.request = originalHttpRequest;
  }

  console.log('  ✓ forwards Content-Type, Authorization, Range headers; no unvouched X-Sfu-Proxied');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedOpts = null;
    http.request = function (opts, callback) {
      capturedOpts = opts;
      return mockHttpRequest({ statusCode: 200 })(opts, callback);
    };
    const req = makeReq({
      method: 'GET',
      params: { nodeId: 'sfu1', 0: 'api/recordings/foo.mp4' },
      originalUrl: '/api/proxy/sfu1/api/recordings/foo.mp4',
      headers: {
        'content-type': 'application/octet-stream',
        'authorization': 'Bearer token123',
        'range': 'bytes=0-1023',
      },
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    // A client-chosen target is not vouched for: no proxied marker unless
    // this pod's own view says the target owns the channel the path names
    // (covered in test/inter-pod-hop-trust.test.js).
    assert.strictEqual(capturedOpts.headers['x-sfu-proxied'], undefined);
    assert.strictEqual(capturedOpts.headers['content-type'], 'application/octet-stream');
    assert.strictEqual(capturedOpts.headers['authorization'], 'Bearer token123');
    assert.strictEqual(capturedOpts.headers['range'], 'bytes=0-1023');
    http.request = originalHttpRequest;
  }

  console.log('  ✓ forwards POST body as JSON when req.body is object');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedPayload = null;
    http.request = function (opts, callback) {
      const req = new EventEmitter();
      req.write = (data) => { capturedPayload = data; };
      req.end = () => {
        const upRes = new EventEmitter();
        upRes.statusCode = 201;
        upRes.headers = {};
        upRes.pipe = (dest) => { dest.end(); };
        setImmediate(() => callback(upRes));
      };
      req.destroy = () => {};
      req.on = EventEmitter.prototype.on;
      return req;
    };
    const req = makeReq({
      method: 'POST',
      params: { nodeId: 'sfu2', 0: 'api/channels' },
      originalUrl: '/api/proxy/sfu2/api/channels',
      headers: { 'content-type': 'application/json' },
      body: { name: 'test-channel', ttl: 3600 },
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(capturedPayload, '{"name":"test-channel","ttl":3600}');
    assert.strictEqual(res.statusCode, 201);
    http.request = originalHttpRequest;
  }

  console.log('  ✓ forwards PUT body as string when req.body is string');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedPayload = null;
    http.request = function (opts, callback) {
      const req = new EventEmitter();
      req.write = (data) => { capturedPayload = data; };
      req.end = () => {
        const upRes = new EventEmitter();
        upRes.statusCode = 200;
        upRes.headers = {};
        upRes.pipe = (dest) => { dest.end(); };
        setImmediate(() => callback(upRes));
      };
      req.destroy = () => {};
      req.on = EventEmitter.prototype.on;
      return req;
    };
    const req = makeReq({
      method: 'PUT',
      params: { nodeId: 'sfu3', 0: 'api/whip/abc123' },
      originalUrl: '/api/proxy/sfu3/api/whip/abc123',
      headers: { 'content-type': 'application/sdp' },
      body: 'v=0\r\no=- 123 456 IN IP4 0.0.0.0\r\ns=-\r\n',
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(capturedPayload, 'v=0\r\no=- 123 456 IN IP4 0.0.0.0\r\ns=-\r\n');
    assert.strictEqual(res.statusCode, 200);
    http.request = originalHttpRequest;
  }

  console.log('  ✓ forwards PATCH body as Buffer when req.body is Buffer');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedPayload = null;
    http.request = function (opts, callback) {
      const req = new EventEmitter();
      req.write = (data) => { capturedPayload = data; };
      req.end = () => {
        const upRes = new EventEmitter();
        upRes.statusCode = 200;
        upRes.headers = {};
        upRes.pipe = (dest) => { dest.end(); };
        setImmediate(() => callback(upRes));
      };
      req.destroy = () => {};
      req.on = EventEmitter.prototype.on;
      return req;
    };
    const bodyBuf = Buffer.from('binary-data', 'utf8');
    const req = makeReq({
      method: 'PATCH',
      params: { nodeId: 'sfu1', 0: 'api/streams/xyz' },
      originalUrl: '/api/proxy/sfu1/api/streams/xyz',
      body: bodyBuf,
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.ok(Buffer.isBuffer(capturedPayload));
    assert.strictEqual(capturedPayload.toString(), 'binary-data');
    http.request = originalHttpRequest;
  }

  console.log('  ✓ returns 504 on upstream timeout');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    http.request = mockHttpRequest({ timeout: true });
    const req = makeReq({ params: { nodeId: 'sfu1', 0: 'api/slow' } });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(res.statusCode, 504);
    assert.deepStrictEqual(res.body, { error: 'upstream timeout' });
    http.request = originalHttpRequest;
  }

  console.log('  ✓ returns 502 on upstream connection error');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    http.request = mockHttpRequest({ error: new Error('ECONNREFUSED') });
    const req = makeReq({ params: { nodeId: 'sfu1', 0: 'api/health' } });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(res.statusCode, 502);
    assert.deepStrictEqual(res.body, { error: 'ECONNREFUSED' });
    http.request = originalHttpRequest;
  }

  console.log('  ✓ filters hop-by-hop headers (connection, transfer-encoding)');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    http.request = mockHttpRequest({
      statusCode: 200,
      upstreamHeaders: {
        'content-type': 'application/json',
        'connection': 'keep-alive',
        'transfer-encoding': 'chunked',
        'x-custom-header': 'should-pass',
      },
    });
    const req = makeReq({ params: { nodeId: 'sfu1', 0: 'api/health' } });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(res.getHeader('content-type'), 'application/json');
    assert.strictEqual(res.getHeader('x-custom-header'), 'should-pass');
    assert.strictEqual(res.getHeader('connection'), undefined);
    assert.strictEqual(res.getHeader('transfer-encoding'), undefined);
    http.request = originalHttpRequest;
  }

  console.log('  ✓ proxies DELETE method correctly');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedMethod = null;
    http.request = function (opts, callback) {
      capturedMethod = opts.method;
      return mockHttpRequest({ statusCode: 204 })(opts, callback);
    };
    const req = makeReq({
      method: 'DELETE',
      params: { nodeId: 'sfu2', 0: 'api/channels/arn:aws:ivs:us-west-2:123:channel/abc' },
      originalUrl: '/api/proxy/sfu2/api/channels/arn:aws:ivs:us-west-2:123:channel/abc',
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(capturedMethod, 'DELETE');
    assert.strictEqual(res.statusCode, 204);
    http.request = originalHttpRequest;
  }

  console.log('  ✓ handles empty req.body for DELETE (no payload)');
  {
    delete require.cache[require.resolve('../src/api/proxy.js')];
    const coordination = mockCoordination({
      connected: true,
      member: { host: '10.0.1.5', port: 3001 },
    });
    const proxyHandler = require('../src/api/proxy.js')({ coordination });
    let capturedPayload = null;
    http.request = function (opts, callback) {
      const req = new EventEmitter();
      req.write = (data) => { capturedPayload = data; };
      req.end = () => {
        const upRes = new EventEmitter();
        upRes.statusCode = 204;
        upRes.headers = {};
        upRes.pipe = (dest) => { dest.end(); };
        setImmediate(() => callback(upRes));
      };
      req.destroy = () => {};
      req.on = EventEmitter.prototype.on;
      return req;
    };
    const req = makeReq({
      method: 'DELETE',
      params: { nodeId: 'sfu1', 0: 'api/streams/xyz' },
      originalUrl: '/api/proxy/sfu1/api/streams/xyz',
      body: {},
    });
    const res = makeRes();
    await proxyHandler(req, res);
    await waitForAsync();
    assert.strictEqual(capturedPayload, null);
    assert.strictEqual(res.statusCode, 204);
    http.request = originalHttpRequest;
  }

  console.log('api/proxy.js: passed');
}

run().then(() => {
  console.log('\n========================================');
  console.log('Results: 1/1 passed');
  console.log('========================================');
  process.exit(0);
}).catch(err => {
  console.error('api/proxy.js test failed:', err);
  process.exit(1);
});
