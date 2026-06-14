/**
 * Auth-gate tests for /api/health, /api/health/detailed, /api/info,
 * /api/stats/*, and /api/producers (Wave 9 Layer 1, audit finding #5).
 *
 * Verifies:
 *   - GET /api/health   — public (no auth), returns minimal {nodeId, status, timestamp}
 *   - GET /api/health/detailed — requires adminAuth; 401 without, 200 with
 *   - GET /api/info     — requires adminAuth; 401 without, 200 with
 *   - GET /api/stats    — requires adminAuth
 *   - GET /api/stats/node      — requires adminAuth
 *   - GET /api/stats/transport — requires adminAuth
 *   - GET /api/stats/router    — requires adminAuth
 *   - GET /api/producers — requires adminAuth
 *
 * Run: node --test test/api/health-info-stats-auth-gate.test.js
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const adminAuth = require('../../src/auth/adminAuth');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildApp() {
  const app = express();

  const stub = (_req, res) => res.status(200).json({ ok: true });
  const minimalStub = (_req, res) =>
    res.json({ nodeId: 'test-node', status: 'ok', timestamp: new Date().toISOString() });

  // Replicate the index.js mount shape — minimal public + detailed gated.
  app.get('/api/health', minimalStub);
  app.get('/api/health/detailed', adminAuth, stub);
  app.get('/api/info', adminAuth, stub);
  app.get('/api/stats', adminAuth, stub);
  app.get('/api/stats/node', adminAuth, stub);
  app.get('/api/stats/transport', adminAuth, stub);
  app.get('/api/stats/router', adminAuth, stub);
  app.get('/api/producers', adminAuth, stub);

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
// Routes that must be public (no auth gate)
// ---------------------------------------------------------------------------

const PUBLIC_ROUTES = ['/api/health'];

// Routes that must be behind adminAuth
const GATED_ROUTES = [
  '/api/health/detailed',
  '/api/info',
  '/api/stats',
  '/api/stats/node',
  '/api/stats/transport',
  '/api/stats/router',
  '/api/producers',
];

const ADMIN_TOKEN = 'wave9-health-gate-test-token';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('health/info/stats/producers auth gate (Wave 9 Layer 1, audit finding #5)', () => {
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

  // ── Public route: /api/health must return 200 without auth ─────────────────

  it('GET /api/health — no auth → 200 (k8s probe must not require auth)', async () => {
    const { status, body } = await get(port, '/api/health');
    assert.equal(status, 200, 'GET /api/health must return 200 without auth');
  });

  it('GET /api/health — response includes status field (not detailed payload)', async () => {
    const { status, body } = await get(port, '/api/health');
    assert.equal(status, 200);
    assert.ok('status' in body, 'response should have status field');
    // Must NOT include CPU%, memory%, PID, transport counts — those belong in /detailed
    assert.ok(!('cpu' in body), 'cpu must not be in public /api/health response');
    assert.ok(!('memory' in body), 'memory must not be in public /api/health response');
    assert.ok(!('transports' in body), 'transports must not be in public /api/health response');
    assert.ok(!('system' in body), 'system must not be in public /api/health response');
  });

  // ── Gated routes: no token → 401 ──────────────────────────────────────────

  for (const route of GATED_ROUTES) {
    it(`GET ${route} — no token → 401`, async () => {
      const { status, body } = await get(port, route);
      assert.equal(status, 401, `Expected 401 on ${route} without auth token`);
      assert.equal(body.error, 'admin token required');
    });
  }

  // ── Gated routes: wrong token → 401 ───────────────────────────────────────

  for (const route of GATED_ROUTES) {
    it(`GET ${route} — wrong token → 401`, async () => {
      const { status } = await get(port, route, {
        authorization: 'Bearer wrong-token',
      });
      assert.equal(status, 401, `Expected 401 on ${route} with wrong token`);
    });
  }

  // ── Gated routes: correct token → 200 ─────────────────────────────────────

  for (const route of GATED_ROUTES) {
    it(`GET ${route} — correct Bearer token → 200`, async () => {
      const { status, body } = await get(port, route, {
        authorization: `Bearer ${ADMIN_TOKEN}`,
      });
      assert.equal(status, 200, `Expected 200 on ${route} with correct token`);
      assert.equal(body.ok, true);
    });
  }
});
