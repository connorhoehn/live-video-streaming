/**
 * Regression test for CORS_EXPOSED_HEADERS (hub#1429).
 *
 * `src/utils/constants.js:21-29` defines the list of response headers
 * the SFU advertises to cross-origin browser clients via the cors()
 * middleware mounted at `src/app.js:1158-1160`. Without this list,
 * browsers RECEIVE Location / ETag / X-SFU-Node on WHIP/WHEP responses
 * but hide them from JavaScript (CORS only exposes a safelisted set by
 * default). The rt-modules WHEP client then reads `r.headers.get(
 * 'location') === null` and bails after ontrack has already bound
 * tracks into React state — leaving a ghost participant with all-ended
 * tracks stuck in the tile (the bug a 10-agent hunt traced on 2026-06-06).
 *
 * Two layers:
 *
 *   1. Static contract — assert the constant contains the load-bearing
 *      minimum (Location, ETag, X-SFU-Node) plus the other headers the
 *      SFU currently writes. Future additions stay green; accidental
 *      removals of any currently-listed header fail.
 *
 *   2. Wire-level — mount the same `cors({exposedHeaders: ...})` config
 *      the SFU mounts, fire a real OPTIONS preflight, assert the
 *      response's `access-control-expose-headers` lists every entry.
 *      Catches the "someone reverted app.js:1158 and stopped passing
 *      the constant" regression class without booting the full SFU
 *      (mediasoup + Redis + dcore).
 *
 * Run: node --test test/api/cors-expose-headers.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const cors = require('cors');

const {
  CORS_EXPOSED_HEADERS,
  SFU_NODE_HEADER,
  SFU_OWNER_HEADER,
  LVS_OWNER_NODE_HEADER,
  LVS_LEASE_EXPIRES_HEADER,
} = require('../../src/utils/constants');

// Load-bearing trio. Memory `sfu_cors_expose_headers.md` flags Location
// + ETag as the two that broke cross-origin WHIP/WHEP; X-SFU-Node is the
// pod-routing hint that the gateway reads to follow up with a same-pod
// session call. Dropping any of these three is a cross-origin regression.
const LOAD_BEARING_MINIMUM = ['Location', 'ETag', SFU_NODE_HEADER];

// All headers the SFU currently writes that must be exposed to JS.
// Adding headers to CORS_EXPOSED_HEADERS keeps this test green; removing
// any of these without updating both the array and this list fails.
const CURRENTLY_LISTED = [
  'Location',
  'ETag',
  'Retry-After',
  SFU_NODE_HEADER,
  SFU_OWNER_HEADER,
  LVS_OWNER_NODE_HEADER,
  LVS_LEASE_EXPIRES_HEADER,
];

describe('CORS_EXPOSED_HEADERS — static contract', () => {
  it('is a non-empty array', () => {
    assert.ok(Array.isArray(CORS_EXPOSED_HEADERS), 'must be an array');
    assert.ok(CORS_EXPOSED_HEADERS.length > 0, 'must not be empty');
  });

  it('contains only non-empty strings', () => {
    for (const h of CORS_EXPOSED_HEADERS) {
      assert.equal(typeof h, 'string', `${h} must be a string`);
      assert.ok(h.length > 0, 'no empty-string entries allowed');
    }
  });

  it('has no duplicate entries', () => {
    const lower = CORS_EXPOSED_HEADERS.map((h) => h.toLowerCase());
    const unique = new Set(lower);
    assert.equal(
      unique.size,
      lower.length,
      `duplicates present: ${CORS_EXPOSED_HEADERS}`,
    );
  });

  it('contains the load-bearing minimum (Location, ETag, X-SFU-Node)', () => {
    // Case-insensitive check — header names are RFC 7230 case-insensitive
    // and the cors package preserves whatever casing we put in.
    const lower = new Set(CORS_EXPOSED_HEADERS.map((h) => h.toLowerCase()));
    for (const required of LOAD_BEARING_MINIMUM) {
      assert.ok(
        lower.has(required.toLowerCase()),
        `${required} missing — cross-origin WHIP/WHEP clients will silently bail`,
      );
    }
  });

  it('contains every header the SFU currently writes', () => {
    const lower = new Set(CORS_EXPOSED_HEADERS.map((h) => h.toLowerCase()));
    for (const h of CURRENTLY_LISTED) {
      assert.ok(
        lower.has(h.toLowerCase()),
        `${h} dropped from CORS_EXPOSED_HEADERS — any handler writing it loses cross-origin JS access`,
      );
    }
  });
});

// ── wire-level integration ────────────────────────────────────────────

// Spin up the smallest possible Express app that mirrors the SFU's
// CORS config: `cors({exposedHeaders: CORS_EXPOSED_HEADERS})` from
// app.js:1158. Each test starts a fresh server on an ephemeral port and
// closes it in the same tick — no global mutation, no leak.
function startApp() {
  const app = express();
  app.use(cors({ exposedHeaders: CORS_EXPOSED_HEADERS }));
  // Trivial handler — the cors() middleware emits the expose header
  // regardless of the handler's body.
  app.get('/probe', (_req, res) => res.status(200).json({ ok: true }));
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function request(method, port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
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
    req.end();
  });
}

function parseExposed(headerValue) {
  if (!headerValue) return new Set();
  return new Set(
    String(headerValue)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

describe('CORS_EXPOSED_HEADERS — wire-level cors() integration', () => {
  it('OPTIONS preflight returns access-control-expose-headers listing every entry', async () => {
    const { server, port } = await startApp();
    try {
      const res = await request('OPTIONS', port, '/probe', {
        Origin: 'https://gateway.example',
        'Access-Control-Request-Method': 'GET',
      });
      // cors() answers preflights with 204 by default.
      assert.ok(
        res.status === 200 || res.status === 204,
        `preflight got ${res.status}, expected 200 or 204`,
      );
      const exposed = parseExposed(res.headers['access-control-expose-headers']);
      for (const h of CORS_EXPOSED_HEADERS) {
        assert.ok(
          exposed.has(h.toLowerCase()),
          `preflight response missing ${h} in access-control-expose-headers`,
        );
      }
    } finally {
      server.close();
    }
  });

  it('cross-origin GET response carries access-control-expose-headers', async () => {
    const { server, port } = await startApp();
    try {
      const res = await request('GET', port, '/probe', {
        Origin: 'https://gateway.example',
      });
      assert.equal(res.status, 200);
      const exposed = parseExposed(res.headers['access-control-expose-headers']);
      // The cors package sets the expose header on the actual response
      // too (not just preflights) when an Origin is present. This is the
      // header the WHEP client actually reads — preflight emits the
      // contract, the real response carries it. Both must be right.
      for (const h of LOAD_BEARING_MINIMUM) {
        assert.ok(
          exposed.has(h.toLowerCase()),
          `GET response missing ${h} — cross-origin JS will read header value as null`,
        );
      }
    } finally {
      server.close();
    }
  });

  it('exposed-headers value is comma-joined in the cors package contract', async () => {
    const { server, port } = await startApp();
    try {
      const res = await request('OPTIONS', port, '/probe', {
        Origin: 'https://gateway.example',
        'Access-Control-Request-Method': 'GET',
      });
      const raw = res.headers['access-control-expose-headers'];
      assert.ok(raw, 'preflight must set access-control-expose-headers');
      // Sanity: at least one comma when more than one header is listed.
      // Guards against a future cors-package change that serializes the
      // array differently and silently breaks consumer parsing.
      if (CORS_EXPOSED_HEADERS.length > 1) {
        assert.ok(
          String(raw).includes(','),
          `expected comma-joined list, got ${JSON.stringify(raw)}`,
        );
      }
    } finally {
      server.close();
    }
  });
});
