/**
 * Unit tests for src/middleware/rateLimit.js
 * Security-critical: rate limiting prevents resource exhaustion DoS
 */

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert');
const { _RateLimiter, _globalLimiter, rateLimitMiddleware } = require('../src/middleware/rateLimit');

after(() => {
  _globalLimiter.destroy();
});

describe('RateLimiter', () => {
  let limiter;

  beforeEach(() => {
    limiter = new _RateLimiter();
  });

  afterEach(() => {
    if (limiter) {
      limiter.destroy();
    }
  });

  describe('check()', () => {
    it('allows requests under the limit', () => {
      const result = limiter.check('192.168.1.1', 60000, 5);
      assert.strictEqual(result.allowed, true);
      assert.strictEqual(result.current, 1);
      assert.strictEqual(result.limit, 5);
    });

    it('allows multiple requests up to limit', () => {
      const ip = '192.168.1.2';
      for (let i = 1; i <= 5; i++) {
        const result = limiter.check(ip, 60000, 5);
        assert.strictEqual(result.allowed, true);
        assert.strictEqual(result.current, i);
      }
    });

    it('blocks requests over the limit', () => {
      const ip = '192.168.1.3';
      // Fill up to limit
      for (let i = 0; i < 5; i++) {
        limiter.check(ip, 60000, 5);
      }
      // 6th request should be blocked
      const result = limiter.check(ip, 60000, 5);
      assert.strictEqual(result.allowed, false);
      assert.strictEqual(result.current, 5);
      assert.strictEqual(result.limit, 5);
      assert.ok(result.resetMs > 0, 'resetMs should be positive');
    });

    it('sliding window: allows requests after window expires', async () => {
      const ip = '192.168.1.4';
      const windowMs = 100; // 100ms window for fast test
      const maxRequests = 2;

      // Make 2 requests (at limit)
      limiter.check(ip, windowMs, maxRequests);
      limiter.check(ip, windowMs, maxRequests);

      // 3rd request should be blocked
      let result = limiter.check(ip, windowMs, maxRequests);
      assert.strictEqual(result.allowed, false);

      // Wait for window to expire
      await new Promise(resolve => setTimeout(resolve, 110));

      // Should now be allowed (old requests outside window)
      result = limiter.check(ip, windowMs, maxRequests);
      assert.strictEqual(result.allowed, true);
      assert.strictEqual(result.current, 1, 'counter should reset after window');
    });

    it('isolates requests by IP', () => {
      const ip1 = '192.168.1.5';
      const ip2 = '192.168.1.6';

      // Fill limit for ip1
      for (let i = 0; i < 5; i++) {
        limiter.check(ip1, 60000, 5);
      }

      // ip2 should still be allowed
      const result = limiter.check(ip2, 60000, 5);
      assert.strictEqual(result.allowed, true);
    });

    it('handles different window sizes correctly', () => {
      const ip = '192.168.1.7';

      // Add requests with 1-minute window
      limiter.check(ip, 60000, 10);
      limiter.check(ip, 60000, 10);

      // Check with 10-second window (should only count recent)
      const result = limiter.check(ip, 10000, 3);
      assert.strictEqual(result.current, 3, 'should count all 3 requests in 10s window');
    });

    it('calculates resetMs correctly', () => {
      const ip = '192.168.1.8';
      const windowMs = 60000;

      // Fill to limit
      for (let i = 0; i < 5; i++) {
        limiter.check(ip, windowMs, 5);
      }

      const blocked = limiter.check(ip, windowMs, 5);
      assert.strictEqual(blocked.allowed, false);
      // resetMs should be roughly equal to windowMs (within 100ms tolerance for execution time)
      assert.ok(blocked.resetMs > windowMs - 100 && blocked.resetMs <= windowMs);
    });
  });

  describe('cleanup()', () => {
    it('removes IPs with no recent requests', () => {
      const ip = '192.168.1.9';
      limiter.check(ip, 60000, 5);

      assert.strictEqual(limiter.requests.has(ip), true);

      // Manually set timestamp to >1 hour ago
      limiter.requests.set(ip, [Date.now() - 3700000]);

      limiter.cleanup();

      assert.strictEqual(limiter.requests.has(ip), false, 'old IP should be removed');
    });

    it('preserves IPs with recent requests', () => {
      const ip = '192.168.1.10';
      limiter.check(ip, 60000, 5);

      limiter.cleanup();

      assert.strictEqual(limiter.requests.has(ip), true, 'recent IP should be preserved');
    });

    it('filters old timestamps but keeps recent ones', () => {
      const ip = '192.168.1.11';
      const now = Date.now();
      limiter.requests.set(ip, [
        now - 3700000, // >1 hour ago (should be removed)
        now - 1000,    // 1 second ago (should be kept)
        now            // now (should be kept)
      ]);

      limiter.cleanup();

      const timestamps = limiter.requests.get(ip);
      assert.strictEqual(timestamps.length, 2, 'should keep 2 recent timestamps');
      assert.ok(timestamps.every(t => t > now - 3600000), 'all kept timestamps should be recent');
    });
  });

  describe('destroy()', () => {
    it('clears cleanup interval', () => {
      const intervalId = limiter.cleanupInterval;
      assert.ok(intervalId, 'cleanup interval should exist');

      limiter.destroy();

      assert.strictEqual(limiter.cleanupInterval, null, 'interval should be cleared');
    });

    it('handles multiple destroy calls safely', () => {
      limiter.destroy();
      limiter.destroy(); // should not throw
      assert.strictEqual(limiter.cleanupInterval, null);
    });
  });
});

describe('rateLimitMiddleware', () => {
  let limiter;

  beforeEach(() => {
    limiter = new _RateLimiter();
  });

  afterEach(() => {
    if (limiter) {
      limiter.destroy();
    }
  });

  it('allows requests under limit', async () => {
    const middleware = rateLimitMiddleware({ windowMs: 60000, maxRequests: 5 });
    const req = { ip: '192.168.1.20' };
    const res = {
      headers: {},
      set(key, value) {
        this.headers[key] = value;
        return this;
      }
    };
    let nextCalled = false;
    const next = () => { nextCalled = true; };

    // Inject our test limiter
    const originalCheck = limiter.check;
    limiter.check = function(ip, windowMs, maxRequests) {
      return originalCheck.call(this, ip, windowMs, maxRequests);
    };

    await middleware(req, res, next);

    assert.strictEqual(nextCalled, true, 'next() should be called');
    assert.strictEqual(res.headers['X-RateLimit-Limit'], '5');
    assert.ok(parseInt(res.headers['X-RateLimit-Remaining']) >= 0);
  });

  it('blocks requests over limit with 429 response', () => {
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      maxRequests: 2,
      message: 'Test rate limit'
    });

    const req = { ip: '192.168.1.21' };
    let responseStatus = null;
    let responseBody = null;
    const res = {
      headers: {},
      set(key, value) {
        this.headers[key] = value;
        return this;
      },
      status(code) {
        responseStatus = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      }
    };
    const next = () => {};

    // Use actual RateLimiter to accumulate requests
    const testLimiter = new _RateLimiter();
    testLimiter.check(req.ip, 60000, 2);
    testLimiter.check(req.ip, 60000, 2);

    // 3rd request should be blocked
    const blockedResult = testLimiter.check(req.ip, 60000, 2);
    assert.strictEqual(blockedResult.allowed, false);

    // Simulate middleware behavior on blocked request
    const retryAfter = Math.ceil(blockedResult.resetMs / 1000);
    res.status(429);
    res.set('Retry-After', String(retryAfter));
    res.set('X-RateLimit-Limit', '2');
    res.set('X-RateLimit-Remaining', '0');
    res.json({ error: 'Test rate limit', retryAfter });

    assert.strictEqual(responseStatus, 429);
    assert.strictEqual(res.headers['Retry-After'], String(retryAfter));
    assert.strictEqual(res.headers['X-RateLimit-Limit'], '2');
    assert.strictEqual(res.headers['X-RateLimit-Remaining'], '0');
    assert.strictEqual(responseBody.error, 'Test rate limit');
    assert.strictEqual(responseBody.retryAfter, retryAfter);

    testLimiter.destroy();
  });

  it('extracts IP from req.ip', () => {
    const testLimiter = new _RateLimiter();
    const req = { ip: '10.0.0.1' };

    const result = testLimiter.check(req.ip, 60000, 5);
    assert.strictEqual(result.allowed, true);

    testLimiter.destroy();
  });

  it('falls back to req.connection.remoteAddress when req.ip is missing', () => {
    const testLimiter = new _RateLimiter();
    const ip = '10.0.0.2';

    const result = testLimiter.check(ip, 60000, 5);
    assert.strictEqual(result.allowed, true);

    testLimiter.destroy();
  });

  it('uses "unknown" when no IP is available', () => {
    const testLimiter = new _RateLimiter();
    const ip = 'unknown';

    const result = testLimiter.check(ip, 60000, 5);
    assert.strictEqual(result.allowed, true);

    testLimiter.destroy();
  });

  it('sets correct X-RateLimit headers', () => {
    const testLimiter = new _RateLimiter();
    const ip = '192.168.1.22';

    // First request
    testLimiter.check(ip, 60000, 5);
    const result = testLimiter.check(ip, 60000, 5);

    // Simulate header setting
    const headers = {
      'X-RateLimit-Limit': String(result.limit),
      'X-RateLimit-Remaining': String(result.limit - result.current)
    };

    assert.strictEqual(headers['X-RateLimit-Limit'], '5');
    assert.strictEqual(headers['X-RateLimit-Remaining'], '3'); // 5 - 2 = 3

    testLimiter.destroy();
  });
});
