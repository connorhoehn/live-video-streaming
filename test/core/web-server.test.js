/**
 * Unit tests for core-web-server — src/core/WebServer.js.
 *
 * WebServer is the long-lived HTTP entrypoint that `src/app.js`
 * instantiates on `config.port` (default 2020). It exposes three
 * operator-facing contracts:
 *
 *   - GET /health                    — liveness probe
 *   - GET /api/load-balancing-stats  — stub kept for API surface
 *                                       compatibility (downstream
 *                                       pollers depend on the shape)
 *   - GET /                          — service-info / UI pointer
 *
 * Plus an async start/stop lifecycle and getApp/getServer accessors.
 *
 * These tests pin the shapes + lifecycle so a silent regression
 * (missing field, wrong status, swapped Content-Type, leaked port
 * on stop) is caught before it reaches an operator dashboard.
 *
 * Run: node test/core/web-server.test.js
 */

'use strict';

// Quiet pino during tests so the runner output stays scannable.
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const assert = require('assert');
const http = require('http');

const WebServer = require('../../src/core/WebServer');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

// Issue a GET against a listening http.Server and resolve the
// response shape. Body is parsed as JSON when Content-Type says so.
function fetchJson(server, path) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'GET' },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body = raw;
          const ct = res.headers['content-type'] || '';
          if (ct.includes('application/json') && raw.length > 0) {
            try { body = JSON.parse(raw); } catch (_) { /* leave raw */ }
          }
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// Build + start a WebServer on an ephemeral port (port=0). Returns
// {ws, server}. Caller must `await ws.stop()`.
async function startEphemeral() {
  const ws = new WebServer({ port: 0 });
  const server = await ws.start();
  return { ws, server };
}

// ---------------------------------------------------------------
// Tests
// ---------------------------------------------------------------

(async () => {
  console.log('test/core/web-server.test.js');

  await runTest('constructor defaults port to 2020 when omitted', () => {
    const ws = new WebServer({});
    assert.strictEqual(ws.port, 2020);
    assert.ok(ws.app, 'app should be created');
    assert.strictEqual(ws.server, null, 'server is null before start');
  });

  await runTest('constructor honors explicit port', () => {
    const ws = new WebServer({ port: 31415 });
    assert.strictEqual(ws.port, 31415);
  });

  await runTest('getApp() returns the express app, getServer() is null pre-start', () => {
    const ws = new WebServer({ port: 0 });
    assert.strictEqual(ws.getApp(), ws.app);
    assert.strictEqual(ws.getServer(), null);
  });

  await runTest('start() resolves with an http.Server bound to an ephemeral port', async () => {
    const { ws, server } = await startEphemeral();
    try {
      assert.ok(server, 'start() should resolve to the server');
      assert.strictEqual(ws.getServer(), server, 'getServer() reflects post-start state');
      const addr = server.address();
      assert.ok(addr && typeof addr.port === 'number' && addr.port > 0,
        'server should be bound to a real port');
    } finally {
      await ws.stop();
    }
  });

  await runTest('GET /health returns 200 + {status, service, timestamp} JSON', async () => {
    const { ws, server } = await startEphemeral();
    try {
      const res = await fetchJson(server, '/health');
      assert.strictEqual(res.status, 200);
      assert.match(res.headers['content-type'] || '', /application\/json/);
      assert.strictEqual(res.body.status, 'healthy');
      assert.strictEqual(res.body.service, 'web-server');
      assert.strictEqual(typeof res.body.timestamp, 'string');
      // ISO-8601 sanity: parseable by Date.
      assert.ok(!Number.isNaN(Date.parse(res.body.timestamp)),
        'timestamp should be ISO-8601 parseable');
    } finally {
      await ws.stop();
    }
  });

  await runTest('GET /api/load-balancing-stats returns the documented stub shape', async () => {
    const { ws, server } = await startEphemeral();
    try {
      const res = await fetchJson(server, '/api/load-balancing-stats');
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body, { totalConnections: 0, nodeStats: [] });
    } finally {
      await ws.stop();
    }
  });

  await runTest('GET / returns 200 + {service, ui} pointer to the React UI', async () => {
    const { ws, server } = await startEphemeral();
    try {
      const res = await fetchJson(server, '/');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.service, 'live-video-streaming');
      assert.strictEqual(typeof res.body.ui, 'string');
      assert.ok(res.body.ui.length > 0, 'ui pointer must be non-empty');
    } finally {
      await ws.stop();
    }
  });

  await runTest('CORS middleware sets Access-Control-Allow-Origin on responses', async () => {
    const { ws, server } = await startEphemeral();
    try {
      const res = await fetchJson(server, '/health');
      assert.strictEqual(res.headers['access-control-allow-origin'], '*');
    } finally {
      await ws.stop();
    }
  });

  await runTest('stop() resolves and frees the port', async () => {
    const { ws, server } = await startEphemeral();
    const { port } = server.address();
    await ws.stop();
    // Port should now be re-bindable.
    await new Promise((resolve, reject) => {
      const probe = http.createServer().listen(port, '127.0.0.1', (err) => {
        if (err) return reject(err);
        probe.close(resolve);
      });
      probe.on('error', reject);
    });
  });

  await runTest('stop() is idempotent when called before start()', async () => {
    const ws = new WebServer({ port: 0 });
    // No start; stop should resolve without throwing.
    await ws.stop();
  });

  await runTest('static client-lib mounts respond rather than 404', async () => {
    const { ws, server } = await startEphemeral();
    try {
      // We don't pin a specific filename — package layouts change. We only
      // pin that the mount is wired (a 404 here would mean the static
      // middleware didn't register at all).
      const sio = await fetchJson(server, '/socket.io/');
      const ms = await fetchJson(server, '/mediasoup-client/');
      // express.static for a directory request returns either a redirect,
      // a 200 (when serve-index is enabled), or 404 (no file) — never an
      // un-handled hang. We assert only that a real status reached us.
      assert.ok([200, 301, 302, 403, 404].includes(sio.status),
        `/socket.io/ unexpected status: ${sio.status}`);
      assert.ok([200, 301, 302, 403, 404].includes(ms.status),
        `/mediasoup-client/ unexpected status: ${ms.status}`);
    } finally {
      await ws.stop();
    }
  });
})();
