/**
 * Auth-gate tests for browser-direct LVS channel browse routes (Wave 9 Layer 1).
 *
 * WSG audit finding (WSG-INTEGRATION-SCOPE-2026-06-13 §3b):
 *   "gatewayApi.ts:163-175 calls GET /api/channels/:arn/ready and GET /api/channels
 *   directly against VITE_VIDEO_ENDPOINT, bypassing platform-api's auth stack entirely."
 *
 * Routes gated in this fix:
 *   GET /api/channels              — channel list; exposes ARNs, stream keys, webhook URLs
 *   GET /api/channels/:arn/ready   — readiness signal; exposes participantIds + DTLS state
 *
 * Both are read-only, so adminAuth is the correct tier (mirrors /api/debug/*,
 * /api/cluster/snapshot, etc.).
 *
 * Each route is tested for:
 *   - 401 without a token
 *   - 401 with a wrong token
 *   - 200 with the correct ADMIN_TOKEN
 *   - 500 when ADMIN_TOKEN is unset (misconfiguration loud-fail)
 *
 * Run: node --test test/api/channels/auth-gate-browse.test.js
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

const ADMIN_TOKEN = 'wave9-browse-gate-test-token';
const ENCODED_ARN = encodeURIComponent('arn:local:channel/test-ch');

/**
 * Spin up a minimal Express app that mounts the two routes under test
 * behind adminAuth, using stub handlers that return 200 + { ok: true }.
 * No Redis, mediasoup, or dcore required.
 */
function buildApp() {
  const app = express();

  const stub = (_req, res) => res.status(200).json({ ok: true });

  app.get('/api/channels', adminAuth, stub);
  app.get('/api/channels/:arn/ready', adminAuth, stub);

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
// Routes under test
// ---------------------------------------------------------------------------

const ROUTES = [
  { label: 'GET /api/channels (channel list)', path: '/api/channels' },
  { label: `GET /api/channels/:arn/ready (readiness signal)`, path: `/api/channels/${ENCODED_ARN}/ready` },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('browser-direct channel browse route auth gate (Wave 9 Layer 1)', () => {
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

  // ── No token → 401 ───────────────────────────────────────────────────────

  for (const route of ROUTES) {
    it(`${route.label} — no token → 401`, async () => {
      const { status, body } = await get(port, route.path);
      assert.equal(status, 401, `Expected 401 on ${route.path} without auth token`);
      assert.equal(body.error, 'admin token required');
    });
  }

  // ── Wrong token → 401 ────────────────────────────────────────────────────

  for (const route of ROUTES) {
    it(`${route.label} — wrong token → 401`, async () => {
      const { status, body } = await get(port, route.path, {
        authorization: 'Bearer wrong-token',
      });
      assert.equal(status, 401, `Expected 401 on ${route.path} with wrong token`);
      assert.equal(body.error, 'admin token required');
    });
  }

  // ── Correct ADMIN_TOKEN → 200 ─────────────────────────────────────────────

  for (const route of ROUTES) {
    it(`${route.label} — correct Bearer token → 200`, async () => {
      const { status, body } = await get(port, route.path, {
        authorization: `Bearer ${ADMIN_TOKEN}`,
      });
      assert.equal(status, 200, `Expected 200 on ${route.path} with correct token`);
      assert.equal(body.ok, true);
    });
  }

  // ── ADMIN_TOKEN unset → 500 (misconfiguration loud-fail) ─────────────────

  it('GET /api/channels — ADMIN_TOKEN unset → 500 (misconfiguration, not silent allow)', async () => {
    const prev = process.env.ADMIN_TOKEN;
    delete process.env.ADMIN_TOKEN;

    delete require.cache[require.resolve('../../../src/auth/adminAuth')];
    const freshAdminAuth = require('../../../src/auth/adminAuth');

    const app2 = express();
    app2.get('/api/channels', freshAdminAuth, (_req, res) => res.json({ ok: true }));

    const { server: srv2, port: port2 } = await new Promise((resolve) => {
      const srv = http.createServer(app2);
      srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
    });

    try {
      const { status, body } = await get(port2, '/api/channels', {
        authorization: 'Bearer anything',
      });
      assert.equal(status, 500, 'Should return 500 when ADMIN_TOKEN is unset');
      assert.match(body.error, /ADMIN_TOKEN unset/);
    } finally {
      await closeServer(srv2);
      process.env.ADMIN_TOKEN = prev;
      delete require.cache[require.resolve('../../../src/auth/adminAuth')];
    }
  });
});
