'use strict';
/**
 * Unit tests for src/api/jwks.js and src/api/metrics.js (hub task #2107).
 */

const assert = require('assert');
const crypto = require('crypto');

// ── Stub keys.js before loading jwks ─────────────────────────────────────────

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding:  { type: 'spki',  format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const kid = 'test-kid-1';

let allPublicKeysShouldThrow = false;
require.cache[require.resolve('../../src/auth/keys')] = {
  id: require.resolve('../../src/auth/keys'),
  filename: require.resolve('../../src/auth/keys'),
  loaded: true,
  exports: {
    allPublicKeys: () => {
      if (allPublicKeysShouldThrow) throw new Error('keys unavailable');
      return [{ publicKey, kid }];
    },
    activeKey: () => ({ privateKey, publicKey, kid }),
  },
};

const jwksHandler = require('../../src/api/jwks');

// ── Stub qoeCollector module before loading metrics ───────────────────────────

const PROM_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
require.cache[require.resolve('../../src/services/qoeCollector')] = {
  id: require.resolve('../../src/services/qoeCollector'),
  filename: require.resolve('../../src/services/qoeCollector'),
  loaded: true,
  exports: Object.assign(function QoeCollector() {}, { PROM_CONTENT_TYPE }),
};

const metricsHandler = require('../../src/api/metrics');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    _contentType: null,
    _type: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
    set(k, v)    { if (k === 'Content-Type') this._contentType = v; return this; },
    type(t)      { this._type = t; return this; },
    send(s)      { this.body = s; return this; },
  };
  return res;
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── jwks.js ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('jwks.js — GET /.well-known/jwks.json');

  await test('200 with correct JWKS shape', async () => {
    const h = jwksHandler();
    const res = makeRes();
    h({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(Array.isArray(res.body.keys));
    assert.strictEqual(res.body.keys.length, 1);
    const k = res.body.keys[0];
    assert.strictEqual(k.kid, kid);
    assert.strictEqual(k.alg, 'RS256');
    assert.strictEqual(k.use, 'sig');
    assert.ok(k.kty, 'kty should be present from JWK export');
  });

  await test('500 when allPublicKeys throws', async () => {
    allPublicKeysShouldThrow = true;
    const h = jwksHandler();
    const res = makeRes();
    h({}, res);
    allPublicKeysShouldThrow = false;
    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body.error);
  });

  // ── metrics.js ────────────────────────────────────────────────────────────────

  console.log('metrics.js — GET /metrics');

  await test('503 when qoeCollector is absent', async () => {
    const h = metricsHandler({ qoeCollector: null });
    const res = makeRes();
    h({}, res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('200 with prometheus content-type and formatted text', async () => {
    const collector = { formatPrometheus: () => '# HELP test_metric\ntest_metric 1\n' };
    const h = metricsHandler({ qoeCollector: collector });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res._contentType, PROM_CONTENT_TYPE);
    assert.ok(res.body.includes('test_metric'));
  });

  await test('500 on unexpected error', async () => {
    const collector = { formatPrometheus: () => { throw new Error('format crash'); } };
    const h = metricsHandler({ qoeCollector: collector });
    const res = makeRes();
    await h({}, res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
