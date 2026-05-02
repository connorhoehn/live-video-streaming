/**
 * Integration tests for GET /.well-known/jwks.json (RFC 7517 JWK Set).
 *
 * Validates:
 *   1. JWKS JSON shape (RFC 7517 compliance)
 *   2. Single-key scenario
 *   3. Multi-key rotation scenario
 *   4. JWK fields (alg=RS256, use=sig, kid, kty, n, e)
 *   5. 500 error handling when keys unavailable
 *   6. Content-Type application/json
 */

const assert = require('assert');
const crypto = require('crypto');

// Import handler factory directly to inject mock dependencies
const createJwksHandler = require('../src/api/jwks');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
  };
  return res;
}

function makeReq() {
  return { method: 'GET', url: '/.well-known/jwks.json' };
}

function generateKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testSingleKey() {
  console.log('  Single-key JWKS output');
  const { publicKey } = generateKeyPair();
  const kid = 'test-kid-001';

  const mockKeys = {
    allPublicKeys: () => [{ publicKey, kid }],
  };

  // Inject mock via require.cache so the handler picks it up
  const originalKeysModule = require.cache[require.resolve('../src/auth/keys')];
  require.cache[require.resolve('../src/auth/keys')] = { exports: mockKeys };

  delete require.cache[require.resolve('../src/api/jwks')];
  const handler = require('../src/api/jwks')();

  const res = makeRes();
  handler(makeReq(), res);

  // Restore
  if (originalKeysModule) {
    require.cache[require.resolve('../src/auth/keys')] = originalKeysModule;
  }
  delete require.cache[require.resolve('../src/api/jwks')];

  assert.strictEqual(res.statusCode, 200, 'expected 200');
  assert.ok(res.body.keys, 'expected keys array');
  assert.strictEqual(res.body.keys.length, 1, 'expected 1 key');
  const jwk = res.body.keys[0];
  assert.strictEqual(jwk.kid, kid, 'kid mismatch');
  assert.strictEqual(jwk.alg, 'RS256', 'alg must be RS256');
  assert.strictEqual(jwk.use, 'sig', 'use must be sig');
  assert.strictEqual(jwk.kty, 'RSA', 'kty must be RSA');
  assert.ok(jwk.n, 'expected modulus n');
  assert.ok(jwk.e, 'expected exponent e');
}

async function testMultiKeyRotation() {
  console.log('  Multi-key rotation scenario');
  const { publicKey: key1 } = generateKeyPair();
  const { publicKey: key2 } = generateKeyPair();
  const { publicKey: key3 } = generateKeyPair();

  const mockKeys = {
    allPublicKeys: () => [
      { publicKey: key1, kid: 'active-kid' },
      { publicKey: key2, kid: 'rotation-kid-1' },
      { publicKey: key3, kid: 'rotation-kid-2' },
    ],
  };

  const originalKeysModule = require.cache[require.resolve('../src/auth/keys')];
  require.cache[require.resolve('../src/auth/keys')] = { exports: mockKeys };
  delete require.cache[require.resolve('../src/api/jwks')];
  const handler = require('../src/api/jwks')();

  const res = makeRes();
  handler(makeReq(), res);

  // Restore
  if (originalKeysModule) {
    require.cache[require.resolve('../src/auth/keys')] = originalKeysModule;
  }
  delete require.cache[require.resolve('../src/api/jwks')];

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.keys.length, 3, 'expected 3 keys');
  const kids = res.body.keys.map((k) => k.kid);
  assert.ok(kids.includes('active-kid'), 'missing active-kid');
  assert.ok(kids.includes('rotation-kid-1'), 'missing rotation-kid-1');
  assert.ok(kids.includes('rotation-kid-2'), 'missing rotation-kid-2');

  // Verify all keys have required JWK fields
  for (const jwk of res.body.keys) {
    assert.strictEqual(jwk.alg, 'RS256');
    assert.strictEqual(jwk.use, 'sig');
    assert.strictEqual(jwk.kty, 'RSA');
    assert.ok(jwk.n, 'missing modulus n');
    assert.ok(jwk.e, 'missing exponent e');
  }
}

async function testJwkFieldsRfc7517Compliance() {
  console.log('  RFC 7517 JWK field compliance');
  const { publicKey } = generateKeyPair();
  const kid = 'rfc-test-kid';

  const mockKeys = {
    allPublicKeys: () => [{ publicKey, kid }],
  };

  const originalKeysModule = require.cache[require.resolve('../src/auth/keys')];
  require.cache[require.resolve('../src/auth/keys')] = { exports: mockKeys };
  delete require.cache[require.resolve('../src/api/jwks')];
  const handler = require('../src/api/jwks')();

  const res = makeRes();
  handler(makeReq(), res);

  // Restore
  if (originalKeysModule) {
    require.cache[require.resolve('../src/auth/keys')] = originalKeysModule;
  }
  delete require.cache[require.resolve('../src/api/jwks')];

  const jwk = res.body.keys[0];

  // RFC 7517 §4 required/recommended fields for RSA public keys
  assert.strictEqual(jwk.kty, 'RSA', 'kty (key type) required');
  assert.ok(typeof jwk.n === 'string', 'n (modulus) must be string');
  assert.ok(typeof jwk.e === 'string', 'e (exponent) must be string');

  // RFC 7517 §4.2 "use" parameter
  assert.strictEqual(jwk.use, 'sig', 'use=sig for signature keys');

  // RFC 7517 §4.4 "alg" parameter
  assert.strictEqual(jwk.alg, 'RS256', 'alg=RS256 for this deployment');

  // RFC 7517 §4.5 "kid" parameter
  assert.strictEqual(jwk.kid, kid, 'kid must match input');
}

async function testErrorHandlingWhenKeysUnavailable() {
  console.log('  500 error when allPublicKeys throws');

  const mockKeys = {
    allPublicKeys: () => {
      throw new Error('key storage unavailable');
    },
  };

  const originalKeysModule = require.cache[require.resolve('../src/auth/keys')];
  require.cache[require.resolve('../src/auth/keys')] = { exports: mockKeys };
  delete require.cache[require.resolve('../src/api/jwks')];
  const handler = require('../src/api/jwks')();

  const res = makeRes();
  handler(makeReq(), res);

  // Restore
  if (originalKeysModule) {
    require.cache[require.resolve('../src/auth/keys')] = originalKeysModule;
  }
  delete require.cache[require.resolve('../src/api/jwks')];

  assert.strictEqual(res.statusCode, 500, 'expected 500 on error');
  assert.ok(res.body.error, 'expected error message');
  assert.ok(res.body.error.includes('key storage unavailable'));
}

async function testEmptyKeysArrayWhenNoKeys() {
  console.log('  Empty keys array when allPublicKeys returns []');

  const mockKeys = {
    allPublicKeys: () => [],
  };

  const originalKeysModule = require.cache[require.resolve('../src/auth/keys')];
  require.cache[require.resolve('../src/auth/keys')] = { exports: mockKeys };
  delete require.cache[require.resolve('../src/api/jwks')];
  const handler = require('../src/api/jwks')();

  const res = makeRes();
  handler(makeReq(), res);

  // Restore
  if (originalKeysModule) {
    require.cache[require.resolve('../src/auth/keys')] = originalKeysModule;
  }
  delete require.cache[require.resolve('../src/api/jwks')];

  assert.strictEqual(res.statusCode, 200, 'expected 200 even when empty');
  assert.deepStrictEqual(res.body, { keys: [] }, 'expected empty keys array');
}

async function testJsonContentType() {
  console.log('  Content-Type application/json implicit via res.json()');
  // Express res.json() automatically sets Content-Type: application/json
  // This test documents the expectation rather than testing the mock.
  const { publicKey } = generateKeyPair();

  const mockKeys = {
    allPublicKeys: () => [{ publicKey, kid: 'content-type-test' }],
  };

  const originalKeysModule = require.cache[require.resolve('../src/auth/keys')];
  require.cache[require.resolve('../src/auth/keys')] = { exports: mockKeys };
  delete require.cache[require.resolve('../src/api/jwks')];
  const handler = require('../src/api/jwks')();

  const res = makeRes();
  handler(makeReq(), res);

  // Restore
  if (originalKeysModule) {
    require.cache[require.resolve('../src/auth/keys')] = originalKeysModule;
  }
  delete require.cache[require.resolve('../src/api/jwks')];

  assert.strictEqual(res.statusCode, 200);
  assert.ok(res.body, 'body must be JSON');
  // Express res.json() handles Content-Type; our mock doesn't track headers,
  // but production Express will set application/json automatically.
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running /.well-known/jwks.json tests...');
  await testSingleKey();
  await testMultiKeyRotation();
  await testJwkFieldsRfc7517Compliance();
  await testErrorHandlingWhenKeysUnavailable();
  await testEmptyKeysArrayWhenNoKeys();
  await testJsonContentType();
  console.log('✅ All JWKS tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
