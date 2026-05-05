// Per-IP rate limiter using in-memory Map with TTL.
// No external dependencies (no Redis). Suitable for single-pod deployments;
// multi-pod deployments rely on the LB distributing requests across pods.

const log = require('../log').child({ subsystem: 'rate-limiter' });

class RateLimiter {
  /**
   * @param {object} opts
   * @param {number} opts.maxRequests - Max requests allowed in the window
   * @param {number} opts.windowMs - Window duration in milliseconds
   */
  constructor({ maxRequests, windowMs }) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this._buckets = new Map(); // ip -> { count, resetAt }
    // Periodic cleanup of expired entries to prevent memory leak
    this._cleanupInterval = setInterval(() => this._cleanup(), 60000);
    if (this._cleanupInterval.unref) this._cleanupInterval.unref();
  }

  /**
   * Check if a request from this IP is allowed.
   * @param {string} ip
   * @returns {{ allowed: boolean, remaining: number, resetAt: number }}
   */
  check(ip) {
    const now = Date.now();
    let bucket = this._buckets.get(ip);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this._buckets.set(ip, bucket);
    }
    bucket.count++;
    if (bucket.count > this.maxRequests) {
      return { allowed: false, remaining: 0, resetAt: bucket.resetAt };
    }
    return { allowed: true, remaining: this.maxRequests - bucket.count, resetAt: bucket.resetAt };
  }

  _cleanup() {
    const now = Date.now();
    for (const [ip, bucket] of this._buckets) {
      if (now >= bucket.resetAt) this._buckets.delete(ip);
    }
  }

  destroy() {
    clearInterval(this._cleanupInterval);
    this._buckets.clear();
  }
}

// Shared limiters for WHIP and WHEP
const whipLimiter = new RateLimiter({ maxRequests: 5, windowMs: 60000 });
const whepLimiter = new RateLimiter({ maxRequests: 30, windowMs: 60000 });

/**
 * Express middleware factory for WHIP rate limiting (5 req/min/IP).
 */
function whipRateLimit() {
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const result = whipLimiter.check(ip);
    if (!result.allowed) {
      const retryAfter = Math.ceil((result.resetAt - Date.now()) / 1000);
      log.warn({ ip, endpoint: 'whip' }, 'rate limit exceeded');
      return res.status(429)
        .set('Retry-After', String(retryAfter > 0 ? retryAfter : 1))
        .type('text/plain')
        .send('Too Many Requests — WHIP rate limit exceeded (5/min)');
    }
    next();
  };
}

/**
 * Express middleware factory for WHEP rate limiting (30 req/min/IP).
 */
function whepRateLimit() {
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const result = whepLimiter.check(ip);
    if (!result.allowed) {
      const retryAfter = Math.ceil((result.resetAt - Date.now()) / 1000);
      log.warn({ ip, endpoint: 'whep' }, 'rate limit exceeded');
      return res.status(429)
        .set('Retry-After', String(retryAfter > 0 ? retryAfter : 1))
        .type('text/plain')
        .send('Too Many Requests — WHEP rate limit exceeded (30/min)');
    }
    next();
  };
}

module.exports = {
  RateLimiter,
  whipRateLimit,
  whepRateLimit,
  // Exposed for testing
  _whipLimiter: whipLimiter,
  _whepLimiter: whepLimiter,
};
