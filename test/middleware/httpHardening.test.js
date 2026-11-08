/**
 * Test: HTTP edge hardening (CORS allowlist + body-parser classification).
 *
 * Two regression classes, both of which shipped as silent failures once:
 *
 * 1. CORS denials must be explicit 403s with a metric, never stack-trace
 *    500s. (The Wave 9.1 allowlist passed an Error to cors()'s origin
 *    callback with no error middleware mounted — every disallowed origin
 *    became a 500, which would read as an SFU outage the moment an
 *    operator pinned LVS_CORS_ORIGINS.)
 *
 * 2. Per-route express.json({limit}) caps must actually bind. (A global
 *    express.json() in app.js consumed the body first, so a declared 4kb
 *    cap silently accepted 256KB.) The tripwire test posts an over-cap
 *    body through a route-level parser with NO global parser mounted and
 *    asserts 413 — if anyone reintroduces an app-level parser ahead of
 *    the routes, this test goes red.
 *
 * Run with: node test/middleware/httpHardening.test.js
 */

'use strict';

const assert = require('assert');
const express = require('express');
const cors = require('cors');
const { parseCorsOrigins, corsOriginGuard, bodyErrorHandler } = require('../../src/middleware/httpHardening');
const { register } = require('../../src/observability/metrics');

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

function fakeLog() {
  const entries = { info: [], warn: [], error: [] };
  return {
    entries,
    info: (...a) => entries.info.push(a),
    warn: (...a) => entries.warn.push(a),
    error: (...a) => entries.error.push(a),
  };
}

async function counterValue(name) {
  const m = register.getSingleMetric(name);
  if (!m) return 0;
  const data = await m.get(); // prom-client 15: get() is async
  const values = (data && data.values) || [];
  return values.reduce((sum, v) => sum + (v.value || 0), 0);
}

/** Start an express app on an ephemeral port; returns { url, close }. */
function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function main() {
  const results = [];

  // ── parseCorsOrigins ────────────────────────────────────────────────────

  const DEV = { INSECURE_DEV_MODE: 'true', NODE_ENV: 'development' };
  results.push(await runTest('parseCorsOrigins: unset/star/empty → wildcard only under INSECURE_DEV_MODE', () => {
    const log = fakeLog();
    assert.strictEqual(parseCorsOrigins(undefined, log, DEV).wildcard, true);
    assert.strictEqual(parseCorsOrigins('*', log, DEV).wildcard, true);
    assert.strictEqual(parseCorsOrigins('  ', log, DEV).wildcard, true);
    assert.strictEqual(parseCorsOrigins('*', log, DEV).allowlist, null);
  }));

  results.push(await runTest('parseCorsOrigins: unset/star without the flag (or in production) → closed, empty allowlist', () => {
    for (const env of [{ NODE_ENV: 'development' }, { INSECURE_DEV_MODE: 'true', NODE_ENV: 'production' }]) {
      for (const v of [undefined, '*', '  ']) {
        const cfg = parseCorsOrigins(v, fakeLog(), env);
        assert.strictEqual(cfg.wildcard, false);
        assert.strictEqual(cfg.allowlist.size, 0);
      }
    }
  }));

  results.push(await runTest('corsOriginGuard: empty allowlist still lets a same-origin request through, denies others', async () => {
    const app = express();
    app.use(corsOriginGuard(new Set(), fakeLog()));
    app.get('/x', (req, res) => res.json({ ok: true }));
    const { url, close } = await listen(app);
    try {
      const host = new URL(url).host;
      const same = await fetch(`${url}/x`, { headers: { Origin: `http://${host}` } });
      assert.strictEqual(same.status, 200);
      const other = await fetch(`${url}/x`, { headers: { Origin: 'https://evil.example' } });
      assert.strictEqual(other.status, 403);
    } finally { await close(); }
  }));

  results.push(await runTest('parseCorsOrigins: list is trimmed + Set-ified', () => {
    const log = fakeLog();
    const cfg = parseCorsOrigins(' https://a.example , https://b.example:8443 ,, ', log);
    assert.strictEqual(cfg.wildcard, false);
    assert.deepStrictEqual([...cfg.allowlist].sort(), ['https://a.example', 'https://b.example:8443']);
  }));

  results.push(await runTest('parseCorsOrigins: warns on entries that can never match an Origin', () => {
    const log = fakeLog();
    // Trailing slash, path suffix, missing scheme — all shapes an Origin
    // header never takes; each should produce a startup warn.
    parseCorsOrigins('https://a.example/,https://b.example/app,c.example,https://ok.example', log, DEV);
    assert.strictEqual(log.entries.warn.length, 3, `expected 3 warns, got ${log.entries.warn.length}`);
  }));

  // ── corsOriginGuard ─────────────────────────────────────────────────────

  results.push(await runTest('corsOriginGuard: denied origin → 403 (never 500) + metric; allowed + no-origin pass', async () => {
    const app = express();
    const allow = new Set(['https://good.example']);
    app.use(corsOriginGuard(allow, fakeLog()));
    app.use(cors({ origin: true, exposedHeaders: ['Location'] }));
    app.get('/x', (req, res) => res.json({ ok: true }));
    const { url, close } = await listen(app);
    try {
      const before = await counterValue('sfu_http_cors_denied_total');

      const allowed = await fetch(`${url}/x`, { headers: { Origin: 'https://good.example' } });
      assert.strictEqual(allowed.status, 200);
      assert.strictEqual(allowed.headers.get('access-control-allow-origin'), 'https://good.example');

      const noOrigin = await fetch(`${url}/x`);
      assert.strictEqual(noOrigin.status, 200, 'curl/same-origin (no Origin header) must pass');

      const denied = await fetch(`${url}/x`, { headers: { Origin: 'https://evil.example' } });
      assert.strictEqual(denied.status, 403, `denied origin must 403, got ${denied.status}`);
      assert.deepStrictEqual(await denied.json(), { error: 'origin not allowed' });

      const preflight = await fetch(`${url}/x`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
      });
      assert.strictEqual(preflight.status, 403, 'denied preflight must 403, not 500');

      assert.strictEqual(await counterValue('sfu_http_cors_denied_total') - before, 2, 'both denials counted');
    } finally {
      await close();
    }
  }));

  // ── bodyErrorHandler + per-route caps ───────────────────────────────────

  results.push(await runTest('per-route json cap BINDS with no global parser: over-cap → 413 + metric', async () => {
    const app = express();
    // Mirrors app.js: NO app-level express.json(); route declares its own cap.
    app.post('/t', express.json({ limit: '4kb' }), (req, res) => res.json({ n: JSON.stringify(req.body).length }));
    app.use(bodyErrorHandler(fakeLog()));
    const { url, close } = await listen(app);
    try {
      const before = await counterValue('sfu_http_body_rejected_total');

      const small = await fetch(`${url}/t`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(1024) }),
      });
      assert.strictEqual(small.status, 200, 'under-cap body must parse');

      const big = await fetch(`${url}/t`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(8 * 1024) }),
      });
      assert.strictEqual(big.status, 413, `over-cap body must 413, got ${big.status} — a global parser ahead of the route defeats the cap`);
      assert.deepStrictEqual(await big.json(), { error: 'request body too large' });

      assert.strictEqual(await counterValue('sfu_http_body_rejected_total') - before, 1);
    } finally {
      await close();
    }
  }));

  results.push(await runTest('bodyErrorHandler: malformed JSON → 400, unclassified throw → 500 + metric', async () => {
    const app = express();
    app.post('/t', express.json({ limit: '4kb' }), (req, res) => res.json({ ok: true }));
    app.get('/boom', () => { throw new Error('kaboom'); });
    app.use(bodyErrorHandler(fakeLog()));
    const { url, close } = await listen(app);
    try {
      const malformed = await fetch(`${url}/t`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      });
      assert.strictEqual(malformed.status, 400);
      assert.deepStrictEqual(await malformed.json(), { error: 'malformed request body' });

      const beforeUnhandled = await counterValue('sfu_http_unhandled_error_total');
      const boom = await fetch(`${url}/boom`);
      assert.strictEqual(boom.status, 500);
      assert.deepStrictEqual(await boom.json(), { error: 'internal error' }, 'no stack trace in response body');
      assert.strictEqual(await counterValue('sfu_http_unhandled_error_total') - beforeUnhandled, 1);
    } finally {
      await close();
    }
  }));

  const failed = results.filter((r) => !r).length;
  console.log(failed === 0 ? `\nAll ${results.length} tests passed` : `\n${failed}/${results.length} tests FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
