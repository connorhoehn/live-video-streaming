/**
 * Unit tests for src/middleware/quotaMiddleware.js — quota enforcement middleware.
 *
 * Tests cover:
 *   - checkStreamQuota: allowed, quota exceeded (429 + Retry-After), fail-open on error, missing enforcer
 *   - checkViewerQuota: allowed, quota exceeded (429 + Retry-After), fail-open on error, missing enforcer
 *   - req.quotaAccount attachment for downstream handlers
 */

'use strict';

const assert = require('assert');
const { checkStreamQuota, checkViewerQuota } = require('../src/middleware/quotaMiddleware');

function makeReq({ params = {}, query = {}, body = {} } = {}) {
  return { params, query, body };
}

function makeRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    contentType: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    send(text) { this.body = text; return this; },
    set(key, value) { headers[key] = value; return this; },
    type(t) { this.contentType = t; return this; },
    getHeader(key) { return headers[key]; }
  };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✔ ${name}`);
    return true;
  } catch (err) {
    console.error(`✘ ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────
// checkStreamQuota tests
// ──────────────────────────────────────────────────────────────────────

async function testCheckStreamQuotaAllowed() {
  const enforcer = {
    checkConcurrentStreams: async (account) => ({
      allowed: true,
      current: 5,
      limit: 10
    })
  };

  const req = makeReq({ params: { arn: 'arn:channel:test-1' } });
  const res = makeRes();
  let nextCalled = false;

  await checkStreamQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called when quota allowed');
  assert.strictEqual(req.quotaAccount, 'default', 'should attach quotaAccount to req');
  assert.strictEqual(res.statusCode, 200, 'should not modify status');
}

async function testCheckStreamQuotaExceeded() {
  const enforcer = {
    checkConcurrentStreams: async (account) => ({
      allowed: false,
      current: 10,
      limit: 10
    })
  };

  const req = makeReq({ params: { arn: 'arn:channel:test-2' } });
  const res = makeRes();
  let nextCalled = false;

  await checkStreamQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, false, 'next() should not be called when quota exceeded');
  assert.strictEqual(res.statusCode, 429, 'should return 429 status');
  assert.strictEqual(res.getHeader('Retry-After'), '60', 'should set Retry-After header');
  assert.strictEqual(res.contentType, 'text/plain', 'should set content-type to text/plain');
  assert.ok(res.body.includes('Concurrent stream limit exceeded'), 'body should mention limit');
  assert.ok(res.body.includes('10/10'), 'body should include current/limit counts');
}

async function testCheckStreamQuotaEnforcerMissing() {
  const req = makeReq({ params: { arn: 'arn:channel:test-3' } });
  const res = makeRes();
  let nextCalled = false;

  await checkStreamQuota({})(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called when enforcer missing');
  assert.strictEqual(res.statusCode, 200, 'should not block request');
}

async function testCheckStreamQuotaFailOpen() {
  const enforcer = {
    checkConcurrentStreams: async () => {
      throw new Error('Redis connection failed');
    }
  };

  const req = makeReq({ params: { arn: 'arn:channel:test-4' } });
  const res = makeRes();
  let nextCalled = false;

  await checkStreamQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called on error (fail open)');
  assert.strictEqual(res.statusCode, 200, 'should not block request on error');
}

async function testCheckStreamQuotaDecodesArn() {
  const enforcer = {
    checkConcurrentStreams: async (account) => ({
      allowed: true,
      current: 0,
      limit: 5
    })
  };

  const req = makeReq({ params: { arn: 'arn%3Achannel%3Atest-5' } });
  const res = makeRes();
  let nextCalled = false;

  await checkStreamQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'should handle URL-encoded ARN');
}

// ──────────────────────────────────────────────────────────────────────
// checkViewerQuota tests
// ──────────────────────────────────────────────────────────────────────

async function testCheckViewerQuotaAllowed() {
  const enforcer = {
    checkViewerLimit: async (arn, account) => ({
      allowed: true,
      current: 50,
      limit: 100
    })
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-1' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called when quota allowed');
  assert.strictEqual(req.quotaAccount, 'default', 'should attach quotaAccount to req');
  assert.strictEqual(res.statusCode, 200, 'should not modify status');
}

async function testCheckViewerQuotaExceeded() {
  const enforcer = {
    checkViewerLimit: async (arn, account) => ({
      allowed: false,
      current: 100,
      limit: 100
    })
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-2' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, false, 'next() should not be called when quota exceeded');
  assert.strictEqual(res.statusCode, 429, 'should return 429 status');
  assert.strictEqual(res.getHeader('Retry-After'), '30', 'should set Retry-After header (30s for viewers)');
  assert.strictEqual(res.contentType, 'text/plain', 'should set content-type to text/plain');
  assert.ok(res.body.includes('Viewer limit exceeded'), 'body should mention viewer limit');
  assert.ok(res.body.includes('100/100'), 'body should include current/limit counts');
}

async function testCheckViewerQuotaEnforcerMissing() {
  const req = makeReq({ params: { arn: 'arn:channel:viewer-3' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({})(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called when enforcer missing');
  assert.strictEqual(res.statusCode, 200, 'should not block request');
}

async function testCheckViewerQuotaFailOpen() {
  const enforcer = {
    checkViewerLimit: async () => {
      throw new Error('Redis query timeout');
    }
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-4' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called on error (fail open)');
  assert.strictEqual(res.statusCode, 200, 'should not block request on error');
}

async function testCheckViewerQuotaPassesArnToEnforcer() {
  let capturedArn = null;
  let capturedAccount = null;

  const enforcer = {
    checkViewerLimit: async (arn, account) => {
      capturedArn = arn;
      capturedAccount = account;
      return { allowed: true, current: 0, limit: 100 };
    }
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-5' } });
  const res = makeRes();

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => {});

  assert.strictEqual(capturedArn, 'arn:channel:viewer-5', 'should pass decoded ARN to enforcer');
  assert.strictEqual(capturedAccount, 'default', 'should pass default account to enforcer');
}

async function testCheckViewerQuotaDecodesArn() {
  const enforcer = {
    checkViewerLimit: async (arn, account) => ({
      allowed: true,
      current: 0,
      limit: 100
    })
  };

  const req = makeReq({ params: { arn: 'arn%3Achannel%3Aviewer-6' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'should handle URL-encoded ARN');
}

// ──────────────────────────────────────────────────────────────────────
// Test runner
// ──────────────────────────────────────────────────────────────────────

(async function runAllTests() {
  const tests = [
    // checkStreamQuota
    ['checkStreamQuota: allowed', testCheckStreamQuotaAllowed],
    ['checkStreamQuota: quota exceeded (429)', testCheckStreamQuotaExceeded],
    ['checkStreamQuota: enforcer missing (pass through)', testCheckStreamQuotaEnforcerMissing],
    ['checkStreamQuota: fail open on error', testCheckStreamQuotaFailOpen],
    ['checkStreamQuota: decodes URL-encoded ARN', testCheckStreamQuotaDecodesArn],
    // checkViewerQuota
    ['checkViewerQuota: allowed', testCheckViewerQuotaAllowed],
    ['checkViewerQuota: quota exceeded (429)', testCheckViewerQuotaExceeded],
    ['checkViewerQuota: enforcer missing (pass through)', testCheckViewerQuotaEnforcerMissing],
    ['checkViewerQuota: fail open on error', testCheckViewerQuotaFailOpen],
    ['checkViewerQuota: passes ARN to enforcer', testCheckViewerQuotaPassesArnToEnforcer],
    ['checkViewerQuota: decodes URL-encoded ARN', testCheckViewerQuotaDecodesArn]
  ];

  const results = [];
  for (const [name, fn] of tests) {
    const pass = await runTest(name, fn);
    results.push(pass);
  }

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;

  console.log(`\n${passed}/${results.length} tests passed`);
  if (failed > 0) {
    console.error(`${failed} test(s) failed`);
    process.exit(1);
  }
})();
