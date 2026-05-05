const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

describe('RateLimiter middleware', () => {
  let RateLimiter, whipRateLimit, whepRateLimit;

  beforeEach(() => {
    // Fresh require to avoid state leak between tests
    delete require.cache[require.resolve('../src/middleware/rateLimiter')];
    const module = require('../src/middleware/rateLimiter');
    RateLimiter = module.RateLimiter;
    whipRateLimit = module.whipRateLimit;
    whepRateLimit = module.whepRateLimit;
  });

  describe('RateLimiter.check()', () => {
    let limiter;

    afterEach(() => {
      if (limiter) limiter.destroy();
    });

    it('allows requests under the limit', () => {
      limiter = new RateLimiter({ maxRequests: 3, windowMs: 60000 });

      const result1 = limiter.check('192.168.1.1');
      assert.strictEqual(result1.allowed, true);
      assert.strictEqual(result1.remaining, 2);

      const result2 = limiter.check('192.168.1.1');
      assert.strictEqual(result2.allowed, true);
      assert.strictEqual(result2.remaining, 1);

      const result3 = limiter.check('192.168.1.1');
      assert.strictEqual(result3.allowed, true);
      assert.strictEqual(result3.remaining, 0);
    });

    it('blocks requests over the limit', () => {
      limiter = new RateLimiter({ maxRequests: 2, windowMs: 60000 });

      limiter.check('192.168.1.2');
      limiter.check('192.168.1.2');
      const result = limiter.check('192.168.1.2');

      assert.strictEqual(result.allowed, false);
      assert.strictEqual(result.remaining, 0);
    });

    it('tracks different IPs independently', () => {
      limiter = new RateLimiter({ maxRequests: 1, windowMs: 60000 });

      const result1 = limiter.check('192.168.1.1');
      const result2 = limiter.check('192.168.1.2');

      assert.strictEqual(result1.allowed, true);
      assert.strictEqual(result2.allowed, true);
    });

    it('resets bucket after window expires', () => {
      limiter = new RateLimiter({ maxRequests: 1, windowMs: 100 });

      const result1 = limiter.check('192.168.1.3');
      assert.strictEqual(result1.allowed, true);

      const result2 = limiter.check('192.168.1.3');
      assert.strictEqual(result2.allowed, false);

      // Wait for window to expire
      return new Promise((resolve) => {
        setTimeout(() => {
          const result3 = limiter.check('192.168.1.3');
          assert.strictEqual(result3.allowed, true, 'Should allow after window reset');
          resolve();
        }, 150);
      });
    });

    it('includes resetAt timestamp in result', () => {
      limiter = new RateLimiter({ maxRequests: 5, windowMs: 60000 });
      const before = Date.now();
      const result = limiter.check('192.168.1.4');
      const after = Date.now();

      assert.ok(result.resetAt > before);
      assert.ok(result.resetAt <= after + 60000);
    });

    it('cleanup removes expired buckets', () => {
      limiter = new RateLimiter({ maxRequests: 1, windowMs: 50 });

      limiter.check('192.168.1.5');
      assert.strictEqual(limiter._buckets.size, 1);

      return new Promise((resolve) => {
        setTimeout(() => {
          limiter._cleanup();
          assert.strictEqual(limiter._buckets.size, 0, 'Expired buckets should be removed');
          resolve();
        }, 100);
      });
    });

    it('cleanup does not remove active buckets', () => {
      limiter = new RateLimiter({ maxRequests: 5, windowMs: 60000 });

      limiter.check('192.168.1.6');
      limiter._cleanup();

      assert.strictEqual(limiter._buckets.size, 1, 'Active bucket should remain');
    });

    it('destroy clears all buckets and stops cleanup', () => {
      limiter = new RateLimiter({ maxRequests: 5, windowMs: 60000 });

      limiter.check('192.168.1.7');
      limiter.check('192.168.1.8');
      assert.strictEqual(limiter._buckets.size, 2);

      limiter.destroy();
      assert.strictEqual(limiter._buckets.size, 0);
    });
  });

  describe('whipRateLimit middleware', () => {
    let mockReq, mockRes, nextCalled, responseData, responseStatus, responseHeaders;

    beforeEach(() => {
      nextCalled = false;
      responseData = null;
      responseStatus = 200;
      responseHeaders = {};

      mockReq = { ip: '10.0.0.1' };
      mockRes = {
        status: (code) => {
          responseStatus = code;
          return mockRes;
        },
        set: (key, value) => {
          responseHeaders[key] = value;
          return mockRes;
        },
        type: (contentType) => {
          responseHeaders['Content-Type'] = contentType;
          return mockRes;
        },
        send: (data) => {
          responseData = data;
          return mockRes;
        }
      };
    });

    it('allows requests under limit', () => {
      const middleware = whipRateLimit();
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(responseStatus, 200);
    });

    it('blocks requests over limit with 429', () => {
      const middleware = whipRateLimit();

      // Exhaust the limit (5 requests)
      for (let i = 0; i < 5; i++) {
        middleware(mockReq, mockRes, () => { nextCalled = true; });
      }

      // 6th request should be blocked
      nextCalled = false;
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 429);
      assert.ok(responseData.includes('Too Many Requests'));
      assert.ok(responseData.includes('WHIP'));
    });

    it('includes Retry-After header in 429 response', () => {
      const middleware = whipRateLimit();

      // Exhaust the limit
      for (let i = 0; i < 5; i++) {
        middleware(mockReq, mockRes, () => {});
      }

      middleware(mockReq, mockRes, () => {});

      assert.ok(responseHeaders['Retry-After']);
      const retryAfter = parseInt(responseHeaders['Retry-After'], 10);
      assert.ok(retryAfter > 0 && retryAfter <= 60, 'Retry-After should be 1-60 seconds');
    });

    it('extracts IP from req.ip', () => {
      mockReq.ip = '10.0.0.2';
      const middleware = whipRateLimit();
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
    });

    it('falls back to req.connection.remoteAddress', () => {
      mockReq.ip = undefined;
      mockReq.connection = { remoteAddress: '10.0.0.3' };
      const middleware = whipRateLimit();
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
    });

    it('uses "unknown" when no IP available', () => {
      mockReq.ip = undefined;
      mockReq.connection = {};
      const middleware = whipRateLimit();
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
    });
  });

  describe('whepRateLimit middleware', () => {
    let mockReq, mockRes, nextCalled, responseData, responseStatus, responseHeaders;

    beforeEach(() => {
      nextCalled = false;
      responseData = null;
      responseStatus = 200;
      responseHeaders = {};

      mockReq = { ip: '10.0.1.1' };
      mockRes = {
        status: (code) => {
          responseStatus = code;
          return mockRes;
        },
        set: (key, value) => {
          responseHeaders[key] = value;
          return mockRes;
        },
        type: (contentType) => {
          responseHeaders['Content-Type'] = contentType;
          return mockRes;
        },
        send: (data) => {
          responseData = data;
          return mockRes;
        }
      };
    });

    it('allows requests under limit', () => {
      const middleware = whepRateLimit();
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(responseStatus, 200);
    });

    it('blocks requests over limit with 429', () => {
      const middleware = whepRateLimit();

      // Exhaust the limit (30 requests)
      for (let i = 0; i < 30; i++) {
        middleware(mockReq, mockRes, () => { nextCalled = true; });
      }

      // 31st request should be blocked
      nextCalled = false;
      middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 429);
      assert.ok(responseData.includes('Too Many Requests'));
      assert.ok(responseData.includes('WHEP'));
    });

    it('has higher limit than WHIP', () => {
      // WHIP limit is 5, WHEP limit is 30
      const whipMiddleware = whipRateLimit();
      const whepMiddleware = whepRateLimit();

      const whipReq = { ip: '10.0.2.1' };
      const whepReq = { ip: '10.0.2.2' };

      // WHIP should block at 6
      for (let i = 0; i < 5; i++) {
        whipMiddleware(whipReq, mockRes, () => {});
      }
      let whipBlocked = false;
      whipMiddleware(whipReq, mockRes, () => {});
      if (responseStatus === 429) whipBlocked = true;

      // WHEP should allow 30
      responseStatus = 200;
      let whepAllowed = true;
      for (let i = 0; i < 30; i++) {
        whepMiddleware(whepReq, mockRes, () => {});
        if (responseStatus === 429) {
          whepAllowed = false;
          break;
        }
      }

      assert.strictEqual(whipBlocked, true, 'WHIP should block at 6th request');
      assert.strictEqual(whepAllowed, true, 'WHEP should allow 30 requests');
    });
  });
});
