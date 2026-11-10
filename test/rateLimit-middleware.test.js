/**
 * Unit tests for rate limiting middleware (hub#1032)
 *
 * Validates per-IP rate limiting for WHIP/WHEP endpoints to prevent resource
 * exhaustion by malicious clients creating unlimited transports.
 *
 * User impact: Prevents memory exhaustion attacks by limiting WHIP to 5/min
 * and WHEP to 30/min per IP address.
 */

const assert = require('assert');
const { rateLimitMiddleware, _RateLimiter } = require('../src/middleware/rateLimit');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeReq(ip = '192.168.1.100') {
  return { ip, connection: { remoteAddress: ip } };
}

function makeRes() {
  const headers = {};
  const res = {
    _status: null,
    _json: null,
    status(code) { this._status = code; return this; },
    json(obj) { this._json = obj; return this; },
    set(key, value) { headers[key] = value; return this; },
    getHeader(key) { return headers[key]; }
  };
  return res;
}

// ── Test cases ───────────────────────────────────────────────────────────────

function testAllowsRequestsWithinLimit() {
  const limiter = new _RateLimiter();
  const result1 = limiter.check('192.168.1.1', 60000, 5);
  const result2 = limiter.check('192.168.1.1', 60000, 5);
  const result3 = limiter.check('192.168.1.1', 60000, 5);

  assert.strictEqual(result1.allowed, true);
  assert.strictEqual(result2.allowed, true);
  assert.strictEqual(result3.allowed, true);
  assert.strictEqual(result3.current, 3);
  assert.strictEqual(result3.limit, 5);
}

function testBlocksRequestsExceedingLimit() {
  const limiter = new _RateLimiter();
  // Make 5 requests (limit)
  for (let i = 0; i < 5; i++) {
    const result = limiter.check('192.168.1.2', 60000, 5);
    assert.strictEqual(result.allowed, true);
  }

  // 6th request should be blocked
  const result = limiter.check('192.168.1.2', 60000, 5);
  assert.strictEqual(result.allowed, false);
  assert.strictEqual(result.current, 5);
  assert.ok(result.resetMs > 0);
}

function testIsolatesLimitsByIP() {
  const limiter = new _RateLimiter();
  // IP1 makes 5 requests (at limit)
  for (let i = 0; i < 5; i++) {
    limiter.check('192.168.1.3', 60000, 5);
  }

  // IP2 should still be allowed
  const result = limiter.check('192.168.1.4', 60000, 5);
  assert.strictEqual(result.allowed, true);
  assert.strictEqual(result.current, 1);
}

function testSlidingWindowExpiry() {
  const limiter = new _RateLimiter();
  const windowMs = 100; // 100ms window for fast test
  const maxRequests = 3;

  // Make 3 requests (at limit)
  for (let i = 0; i < 3; i++) {
    const result = limiter.check('192.168.1.5', windowMs, maxRequests);
    assert.strictEqual(result.allowed, true);
  }

  // 4th request blocked
  const blocked = limiter.check('192.168.1.5', windowMs, maxRequests);
  assert.strictEqual(blocked.allowed, false);

  // Wait for window to expire
  return new Promise((resolve) => {
    setTimeout(() => {
      // Should be allowed again
      const result = limiter.check('192.168.1.5', windowMs, maxRequests);
      assert.strictEqual(result.allowed, true, 'Request should be allowed after window expiry');
      resolve();
    }, 110);
  });
}

async function testMiddlewareAllowsRequestsWithinLimit() {
  const middleware = rateLimitMiddleware({ windowMs: 60000, maxRequests: 5, message: 'Too many' });
  const req = makeReq('192.168.1.10');
  const res = makeRes();
  let nextCalled = false;

  await middleware(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true);
  assert.strictEqual(res._status, null);
  assert.strictEqual(res.getHeader('X-RateLimit-Limit'), '5');
}

async function testMiddlewareBlocksExcessRequests() {
  const middleware = rateLimitMiddleware({ windowMs: 60000, maxRequests: 2, message: 'Too many' });
  const ip = '192.168.1.11';

  // First 2 requests allowed
  for (let i = 0; i < 2; i++) {
    const req = makeReq(ip);
    const res = makeRes();
    await middleware(req, res, () => {});
  }

  // 3rd request blocked
  const req = makeReq(ip);
  const res = makeRes();
  let nextCalled = false;
  await middleware(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res._status, 429);
  assert.strictEqual(res._json.error, 'Too many');
  assert.ok(res._json.retryAfter > 0);
  assert.strictEqual(res.getHeader('X-RateLimit-Limit'), '2');
  assert.strictEqual(res.getHeader('X-RateLimit-Remaining'), '0');
  assert.ok(res.getHeader('Retry-After'));
  assert.ok(res.getHeader('X-RateLimit-Reset'));
}

async function testMiddlewareSetsRateLimitHeaders() {
  const middleware = rateLimitMiddleware({ windowMs: 60000, maxRequests: 10, message: 'Too many' });
  const req = makeReq('192.168.1.12');
  const res = makeRes();

  await middleware(req, res, () => {});

  assert.strictEqual(res.getHeader('X-RateLimit-Limit'), '10');
  const remaining = parseInt(res.getHeader('X-RateLimit-Remaining'), 10);
  assert.ok(remaining >= 0 && remaining <= 10);
}

function testCleanupRemovesOldEntries() {
  const limiter = new _RateLimiter();
  // Make requests from IP1
  limiter.check('192.168.1.20', 60000, 5);
  limiter.check('192.168.1.21', 60000, 5);

  // Manually trigger cleanup
  limiter.cleanup();

  // Should still have entries (not old enough)
  assert.strictEqual(limiter.requests.size, 2);
}

function testMultipleDifferentWindows() {
  const limiter = new _RateLimiter();
  const ip = '192.168.1.30';

  // 5 requests with 1 minute window (WHIP-like)
  for (let i = 0; i < 5; i++) {
    const result = limiter.check(ip, 60000, 5);
    assert.strictEqual(result.allowed, true);
  }

  // 6th WHIP-like request blocked
  const result6 = limiter.check(ip, 60000, 5);
  assert.strictEqual(result6.allowed, false);

  // But 30-request WHEP-like window should still have room
  const whepResult = limiter.check(ip, 60000, 30);
  assert.strictEqual(whepResult.allowed, true);
  assert.strictEqual(whepResult.current, 6); // 5 from WHIP attempts + this one
}

// ── Run tests ────────────────────────────────────────────────────────────────

const tests = [
  { name: 'Allows requests within limit', fn: testAllowsRequestsWithinLimit },
  { name: 'Blocks requests exceeding limit', fn: testBlocksRequestsExceedingLimit },
  { name: 'Isolates limits by IP', fn: testIsolatesLimitsByIP },
  { name: 'Sliding window expiry (async)', fn: testSlidingWindowExpiry },
  { name: 'Middleware allows requests within limit', fn: testMiddlewareAllowsRequestsWithinLimit },
  { name: 'Middleware blocks excess requests', fn: testMiddlewareBlocksExcessRequests },
  { name: 'Middleware sets rate limit headers', fn: testMiddlewareSetsRateLimitHeaders },
  { name: 'Cleanup removes old entries', fn: testCleanupRemovesOldEntries },
  { name: 'Multiple different windows', fn: testMultipleDifferentWindows }
];

let passed = 0;
let failed = 0;

async function runTests() {
  for (const test of tests) {
    try {
      await test.fn();
      console.log(`✓ ${test.name}`);
      passed++;
    } catch (err) {
      console.error(`✗ ${test.name}`);
      console.error(`  ${err.message}`);
      if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
      failed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
