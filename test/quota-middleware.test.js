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

// hub#1231 — checkViewerQuota architectural change: the middleware no longer
// GATES on the current viewer count (that race-overshot the cap at limit-1
// under concurrency). It now RESOLVES the per-account limit via
// resolveQuota(account, 'MAX_VIEWERS_PER_CHANNEL') and attaches it to req
// alongside req.quotaAccount. The WHEP handler performs the atomic admit
// via QuotaEnforcer.tryIncrementViewers — that's where 429s now come from
// (see quota-viewer-over-admission.test.js for the admission-side tests).
//
// Consequently:
//   - the "exceeded → 429" middleware test moved to the WHEP handler's
//     surface (or is exercised at the enforcer level in the new test file)
//   - the "passes ARN to enforcer" test was rewritten to assert the new
//     contract (passes account to resolveQuota)
//   - "allowed" / "decode ARN" tests stay but now verify req.viewerQuotaLimit
//     is attached.

async function testCheckViewerQuotaAttachesLimit() {
  const enforcer = {
    resolveQuota: async (account, quotaName) => {
      assert.strictEqual(quotaName, 'MAX_VIEWERS_PER_CHANNEL');
      return 100;
    }
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-1' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should always be called (middleware no longer gates)');
  assert.strictEqual(req.quotaAccount, 'default', 'should attach quotaAccount to req');
  assert.strictEqual(req.viewerQuotaLimit, 100, 'should attach resolved limit to req');
  assert.strictEqual(res.statusCode, 200, 'should not modify status');
}

async function testCheckViewerQuotaPassesThroughEvenAtCap() {
  // hub#1231: middleware no longer 429s when the counter equals the cap.
  // The handler's atomic CHECK-AND-INCR is the only gate now. The middleware
  // unconditionally calls next() so the handler can do the admit.
  const enforcer = {
    resolveQuota: async () => 100
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-2' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'middleware no longer gates — should call next()');
  assert.strictEqual(res.statusCode, 200, 'middleware should not 429 anymore');
  assert.strictEqual(req.viewerQuotaLimit, 100);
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
  // resolveQuota throws → middleware admits with limit=0 (unlimited fallback)
  // so a Redis blip during quota lookup doesn't 429-storm legitimate viewers.
  const enforcer = {
    resolveQuota: async () => {
      throw new Error('Redis query timeout');
    }
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-4' } });
  const res = makeRes();
  let nextCalled = false;

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next() should be called on error (fail open)');
  assert.strictEqual(res.statusCode, 200, 'should not block request on error');
  assert.strictEqual(req.viewerQuotaLimit, 0, 'fail-open fallback is unlimited (limit=0)');
}

async function testCheckViewerQuotaResolvesAccount() {
  // hub#1231 contract: middleware passes the resolved account to
  // resolveQuota (not the ARN — the limit is per-account, not per-channel).
  let capturedAccount = null;

  const enforcer = {
    resolveQuota: async (account, quotaName) => {
      capturedAccount = account;
      assert.strictEqual(quotaName, 'MAX_VIEWERS_PER_CHANNEL');
      return 100;
    }
  };

  const req = makeReq({ params: { arn: 'arn:channel:viewer-5' } });
  const res = makeRes();

  await checkViewerQuota({ quotaEnforcer: enforcer })(req, res, () => {});

  assert.strictEqual(capturedAccount, 'default', 'should pass default account to resolveQuota');
}

async function testCheckViewerQuotaDecodesArn() {
  const enforcer = {
    resolveQuota: async () => 100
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
    // checkViewerQuota (hub#1231 — middleware no longer gates; admission
    // moved to the WHEP handler via tryIncrementViewers)
    ['checkViewerQuota: attaches resolved limit to req', testCheckViewerQuotaAttachesLimit],
    ['checkViewerQuota: passes through even at cap (handler gates now)', testCheckViewerQuotaPassesThroughEvenAtCap],
    ['checkViewerQuota: enforcer missing (pass through)', testCheckViewerQuotaEnforcerMissing],
    ['checkViewerQuota: fail open on error', testCheckViewerQuotaFailOpen],
    ['checkViewerQuota: resolves account for resolveQuota call', testCheckViewerQuotaResolvesAccount],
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
