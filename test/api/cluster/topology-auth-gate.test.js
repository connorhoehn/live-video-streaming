/**
 * Auth-gate tests for cluster topology and SFU registration endpoints (Wave 8 security P0).
 *
 * Audit findings addressed:
 *   #2  GET /api/nodes         — unauthenticated → full pod IP enumeration
 *   #3  GET /api/endpoints     — unauthenticated → pod host/port disclosure
 *   #3  GET /api/peers/stats   — unauthenticated → per-peer connection stats
 *   #4  POST /api/register-sfu — unauthenticated → cluster poisoning via fake nodes
 *   #5  POST /api/select-sfu-node — unauthenticated → cluster topology + routing influence
 *
 * Each route is tested for:
 *   - 401 without a token
 *   - 401 with a wrong token
 *   - 200 with the correct token
 *
 * The test mounts only the routes under test against stub handlers so
 * mediasoup, Redis, and dcore are not required.
 *
 * Run: node --test test/api/cluster/topology-auth-gate.test.js
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const adminAuth = require('../../../src/auth/adminAuth');
const opsAuth = require('../../../src/auth/opsAuth');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ADMIN_TOKEN = 'wave8-topology-admin-token';
const OPS_TOKEN = 'wave8-topology-ops-token';

/**
 * Spin up a minimal Express app that mounts the five routes under test
 * behind the correct middleware, using stub handlers that return 200 + { ok: true }.
 */
function buildApp() {
  const app = express();
  app.use(express.json());

  const stub = (_req, res) => res.status(200).json({ ok: true });

  // adminAuth-gated read endpoints (findings #2 + #3)
  app.get('/api/nodes', adminAuth, stub);
  app.get('/api/endpoints', adminAuth, stub);
  app.get('/api/peers/stats', adminAuth, stub);

  // opsAuth-gated write endpoints (findings #4 + #5)
  app.post('/api/register-sfu', opsAuth, stub);
  app.post('/api/select-sfu-node', opsAuth, stub);

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function request(port, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const opts = { host: '127.0.0.1', port, method, path, headers };
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (body) {
      req.setHeader('Content-Type', 'application/json');
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

const get = (port, path, headers = {}) => request(port, 'GET', path, headers);
const post = (port, path, headers = {}, body = {}) => request(port, 'POST', path, headers, body);

// ---------------------------------------------------------------------------
// Route definitions for parametric tests
// ---------------------------------------------------------------------------

const ADMIN_ROUTES = [
  { method: 'GET',  path: '/api/nodes',       call: (port, hdrs) => get(port, '/api/nodes', hdrs) },
  { method: 'GET',  path: '/api/endpoints',   call: (port, hdrs) => get(port, '/api/endpoints', hdrs) },
  { method: 'GET',  path: '/api/peers/stats', call: (port, hdrs) => get(port, '/api/peers/stats', hdrs) },
];

const OPS_ROUTES = [
  { method: 'POST', path: '/api/register-sfu',     call: (port, hdrs) => post(port, '/api/register-sfu', hdrs) },
  { method: 'POST', path: '/api/select-sfu-node',  call: (port, hdrs) => post(port, '/api/select-sfu-node', hdrs) },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('cluster topology + SFU registration endpoint auth gate (Wave 8 security P0)', () => {
  let server;
  let port;
  let savedAdmin;
  let savedOps;

  before(async () => {
    savedAdmin = process.env.ADMIN_TOKEN;
    savedOps = process.env.OPS_TOKEN;
    process.env.ADMIN_TOKEN = ADMIN_TOKEN;
    process.env.OPS_TOKEN = OPS_TOKEN;
    ({ server, port } = await buildApp());
  });

  after(async () => {
    await closeServer(server);
    if (savedAdmin === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = savedAdmin;
    if (savedOps === undefined) delete process.env.OPS_TOKEN;
    else process.env.OPS_TOKEN = savedOps;
  });

  // ── adminAuth-gated read endpoints ─────────────────────────────────────────

  for (const route of ADMIN_ROUTES) {
    it(`${route.method} ${route.path} — no token → 401`, async () => {
      const { status, body } = await route.call(port, {});
      assert.equal(status, 401, `Expected 401 on ${route.path} without token`);
      assert.equal(body.error, 'admin token required');
    });
  }

  for (const route of ADMIN_ROUTES) {
    it(`${route.method} ${route.path} — wrong token → 401`, async () => {
      const { status, body } = await route.call(port, { authorization: 'Bearer bad-token' });
      assert.equal(status, 401, `Expected 401 on ${route.path} with wrong token`);
      assert.equal(body.error, 'admin token required');
    });
  }

  for (const route of ADMIN_ROUTES) {
    it(`${route.method} ${route.path} — correct ADMIN_TOKEN → 200`, async () => {
      const { status, body } = await route.call(port, { authorization: `Bearer ${ADMIN_TOKEN}` });
      assert.equal(status, 200, `Expected 200 on ${route.path} with correct token`);
      assert.equal(body.ok, true);
    });
  }

  // ── opsAuth-gated write endpoints ─────────────────────────────────────────

  for (const route of OPS_ROUTES) {
    it(`${route.method} ${route.path} — no token → 401`, async () => {
      const { status, body } = await route.call(port, {});
      assert.equal(status, 401, `Expected 401 on ${route.path} without token`);
      assert.equal(body.error, 'ops token required');
    });
  }

  for (const route of OPS_ROUTES) {
    it(`${route.method} ${route.path} — wrong token → 401`, async () => {
      const { status, body } = await route.call(port, { authorization: 'Bearer bad-token' });
      assert.equal(status, 401, `Expected 401 on ${route.path} with wrong token`);
      assert.equal(body.error, 'ops token required');
    });
  }

  for (const route of OPS_ROUTES) {
    it(`${route.method} ${route.path} — correct OPS_TOKEN → 200`, async () => {
      const { status, body } = await route.call(port, { authorization: `Bearer ${OPS_TOKEN}` });
      assert.equal(status, 200, `Expected 200 on ${route.path} with correct OPS token`);
      assert.equal(body.ok, true);
    });
  }

  // ── opsAuth fallback: ADMIN_TOKEN accepted when OPS_TOKEN is unset ─────────

  for (const route of OPS_ROUTES) {
    it(`${route.method} ${route.path} — ADMIN_TOKEN accepted as opsAuth fallback when OPS_TOKEN unset`, async () => {
      // Temporarily unset OPS_TOKEN so opsAuth falls back to ADMIN_TOKEN.
      const savedOpsInner = process.env.OPS_TOKEN;
      delete process.env.OPS_TOKEN;

      // Rebuild a fresh app that reads the updated env.
      delete require.cache[require.resolve('../../../src/auth/opsAuth')];
      const freshOpsAuth = require('../../../src/auth/opsAuth');

      const app2 = express();
      app2.use(express.json());
      app2.post(route.path, freshOpsAuth, (_req, res) => res.json({ ok: true }));

      const { server: srv2, port: port2 } = await new Promise((resolve) => {
        const srv = http.createServer(app2);
        srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
      });

      try {
        const { status, body } = await post(port2, route.path, { authorization: `Bearer ${ADMIN_TOKEN}` });
        assert.equal(status, 200, `opsAuth fallback should accept ADMIN_TOKEN on ${route.path}`);
        assert.equal(body.ok, true);
      } finally {
        await closeServer(srv2);
        process.env.OPS_TOKEN = savedOpsInner;
        // Restore original opsAuth in require cache.
        delete require.cache[require.resolve('../../../src/auth/opsAuth')];
      }
    });
  }

  // ── Misconfiguration: both tokens unset → 500 ─────────────────────────────

  it('POST /api/register-sfu — both OPS_TOKEN and ADMIN_TOKEN unset → 500 (misconfiguration)', async () => {
    const savedAdminInner = process.env.ADMIN_TOKEN;
    const savedOpsInner = process.env.OPS_TOKEN;
    delete process.env.ADMIN_TOKEN;
    delete process.env.OPS_TOKEN;

    delete require.cache[require.resolve('../../../src/auth/opsAuth')];
    const freshOpsAuth = require('../../../src/auth/opsAuth');

    const app3 = express();
    app3.use(express.json());
    app3.post('/api/register-sfu', freshOpsAuth, (_req, res) => res.json({ ok: true }));

    const { server: srv3, port: port3 } = await new Promise((resolve) => {
      const srv = http.createServer(app3);
      srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
    });

    try {
      const { status, body } = await post(port3, '/api/register-sfu', { authorization: 'Bearer anything' });
      assert.equal(status, 500, 'Should return 500 when both OPS_TOKEN and ADMIN_TOKEN are unset');
      assert.match(body.error, /OPS_TOKEN/, 'Error body should mention OPS_TOKEN');
    } finally {
      await closeServer(srv3);
      process.env.ADMIN_TOKEN = savedAdminInner;
      process.env.OPS_TOKEN = savedOpsInner;
      delete require.cache[require.resolve('../../../src/auth/opsAuth')];
    }
  });
});
