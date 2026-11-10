'use strict';
/**
 * Unit tests for src/api/jwks.js (hub task #2107). The /api/metrics route is
 * served by src/observability/metricsMiddleware.js and tested with it.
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

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
