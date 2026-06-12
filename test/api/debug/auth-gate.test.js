/**
 * Auth-gate tests for unauthenticated debug endpoints (Wave 7 Stream 1.1).
 *
 * Verifies that every debug endpoint that previously returned 200 without
 * auth now returns 401 when no token is provided and 200 when the correct
 * Bearer token is supplied.
 *
 * Endpoints under test (all added adminAuth middleware in Wave 7 Stream 1.1):
 *   GET /api/debug/state
 *   GET /api/debug/aggregate
 *   GET /api/debug/cluster-membership
 *   GET /api/debug/ice-config
 *   GET /diag
 *
 * The test mounts only the specific routes under test against stub handlers
 * so mediasoup, Redis, and dcore are not required.
 *
 * Run: node --test test/api/debug/auth-gate.test.js
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const adminAuth = require('../../../src/auth/adminAuth');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Spin up a minimal Express app that mounts each debug route behind adminAuth,
 * using stub handlers that just return 200 + { ok: true }.
 * Returns { server, port } — caller must call close() to tear down.
 */
function buildApp() {
  const app = express();

  // Stub handlers — we only care about auth behavior, not response bodies.
  const stub = (_req, res) => res.status(200).json({ ok: true });

  app.get('/api/debug/state', adminAuth, stub);
  app.get('/api/debug/aggregate', adminAuth, stub);
  app.get('/api/debug/cluster-membership', adminAuth, stub);
  app.get('/api/debug/ice-config', adminAuth, stub);
  app.get('/diag', adminAuth, stub);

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

/**
 * Fire a plain GET against the test server.
 * Returns { status, body } — body is parsed JSON if Content-Type is JSON.
 */
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body;
          try { body = JSON.parse(raw); } catch (_) { body = raw; }
          resolve({ status: res.statusCode, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// The five endpoints under test
// ---------------------------------------------------------------------------

const DEBUG_ROUTES = [
  '/api/debug/state',
  '/api/debug/aggregate',
  '/api/debug/cluster-membership',
  '/api/debug/ice-config',
  '/diag',
];

const ADMIN_TOKEN = 'wave7-stream11-test-token';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('debug endpoint auth gate (Wave 7 Stream 1.1)', () => {
  let server;
  let port;
  let savedToken;

  before(async () => {
    savedToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = ADMIN_TOKEN;
    ({ server, port } = await buildApp());
  });

  after(async () => {
    await closeServer(server);
    if (savedToken === undefined) {
      delete process.env.ADMIN_TOKEN;
    } else {
      process.env.ADMIN_TOKEN = savedToken;
    }
  });

  // ── Unauthenticated requests must be rejected ─────────────────────────────

  for (const route of DEBUG_ROUTES) {
    it(`GET ${route} — no token → 401`, async () => {
      const { status, body } = await get(port, route);
      assert.equal(status, 401, `Expected 401 on ${route} without auth token`);
      assert.equal(body.error, 'admin token required',
        `Expected admin-token error body on ${route}`);
    });
  }

  for (const route of DEBUG_ROUTES) {
    it(`GET ${route} — wrong token → 401`, async () => {
      const { status, body } = await get(port, route, {
        authorization: 'Bearer wrong-token',
      });
      assert.equal(status, 401, `Expected 401 on ${route} with wrong token`);
      assert.equal(body.error, 'admin token required');
    });
  }

  // ── Authenticated requests must pass through ──────────────────────────────

  for (const route of DEBUG_ROUTES) {
    it(`GET ${route} — correct Bearer token → 200`, async () => {
      const { status, body } = await get(port, route, {
        authorization: `Bearer ${ADMIN_TOKEN}`,
      });
      assert.equal(status, 200, `Expected 200 on ${route} with correct token`);
      assert.equal(body.ok, true, `Expected stub body { ok: true } on ${route}`);
    });
  }

  // ── ADMIN_TOKEN misconfiguration (500) ────────────────────────────────────
  //
  // Tests the loud-fail posture inherited from adminAuth.js: when ADMIN_TOKEN
  // is unset the server must respond 500 rather than silently allowing traffic.
  // We spin a second app with ADMIN_TOKEN unset for this case.

  it('GET /api/debug/state — ADMIN_TOKEN unset → 500 (misconfiguration, not silent allow)', async () => {
    const prevToken = process.env.ADMIN_TOKEN;
    delete process.env.ADMIN_TOKEN;

    // Re-require adminAuth fresh so it reads the updated env.
    delete require.cache[require.resolve('../../../src/auth/adminAuth')];
    const freshAdminAuth = require('../../../src/auth/adminAuth');

    const app2 = express();
    app2.get('/api/debug/state', freshAdminAuth, (_req, res) => res.json({ ok: true }));

    const { server: srv2, port: port2 } = await new Promise((resolve) => {
      const srv = http.createServer(app2);
      srv.listen(0, '127.0.0.1', () => {
        const { port: p } = srv.address();
        resolve({ server: srv, port: p });
      });
    });

    try {
      const { status, body } = await get(port2, '/api/debug/state', {
        authorization: 'Bearer anything',
      });
      assert.equal(status, 500, 'Should return 500 when ADMIN_TOKEN is unset');
      assert.match(body.error, /ADMIN_TOKEN unset/,
        'Error body should mention ADMIN_TOKEN unset');
    } finally {
      await closeServer(srv2);
      process.env.ADMIN_TOKEN = prevToken;
      // Restore original adminAuth in require cache.
      delete require.cache[require.resolve('../../../src/auth/adminAuth')];
    }
  });
});
