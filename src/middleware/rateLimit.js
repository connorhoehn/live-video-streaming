/**
 * Simple in-memory rate limiter middleware for WHIP/WHEP endpoints.
 * Tracks requests per IP using sliding window algorithm.
 *
 * Task hub#1032: Prevent resource exhaustion by malicious clients creating
 * unlimited transports. Per-IP limits: 5 WHIP/min, 30 WHEP/min.
 */

const log = require('../log').child({ subsystem: 'rate-limit' });

class RateLimiter {
  constructor() {
    // Map<IP, Array<timestamp>>
    this.requests = new Map();
    // Cleanup interval to prevent memory leak
    this.cleanupInterval = setInterval(() => this.cleanup(), 60000);
  }

  cleanup() {
    const now = Date.now();
    const oneHourAgo = now - 3600000;
    for (const [ip, timestamps] of this.requests.entries()) {
      const recent = timestamps.filter(t => t > oneHourAgo);
      if (recent.length === 0) {
        this.requests.delete(ip);
      } else {
        this.requests.set(ip, recent);
      }
    }
  }

  check(ip, windowMs, maxRequests) {
    const now = Date.now();
    const windowStart = now - windowMs;

    if (!this.requests.has(ip)) {
      this.requests.set(ip, []);
    }

    const timestamps = this.requests.get(ip);
    const recentRequests = timestamps.filter(t => t > windowStart);

    if (recentRequests.length >= maxRequests) {
      const oldestRequest = Math.min(...recentRequests);
      const resetMs = oldestRequest + windowMs - now;
      return { allowed: false, resetMs, current: recentRequests.length, limit: maxRequests };
    }

    recentRequests.push(now);
    this.requests.set(ip, recentRequests);
    return { allowed: true, current: recentRequests.length, limit: maxRequests };
  }

  destroy() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }
}

// Singleton instance
const globalLimiter = new RateLimiter();

/**
 * Create a rate limiting middleware
 * @param {object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.maxRequests - Max requests per window
 * @param {string} options.message - Error message
 * @returns {Function} Express middleware
 */
function rateLimitMiddleware({ windowMs, maxRequests, message = 'Too many requests' }) {
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const result = globalLimiter.check(ip, windowMs, maxRequests);

    if (!result.allowed) {
      const retryAfter = Math.ceil(result.resetMs / 1000);
      log.warn({ ip, current: result.current, limit: result.limit, retryAfter }, 'rate limit exceeded');
      return res.status(429)
        .set('Retry-After', String(retryAfter))
        .set('X-RateLimit-Limit', String(result.limit))
        .set('X-RateLimit-Remaining', '0')
        .set('X-RateLimit-Reset', String(Math.ceil((Date.now() + result.resetMs) / 1000)))
        .json({
          error: message,
          retryAfter
        });
    }

    res.set('X-RateLimit-Limit', String(result.limit));
    res.set('X-RateLimit-Remaining', String(result.limit - result.current));
    next();
  };
}

/**
 * WHIP endpoint rate limiter: 5 requests per minute per IP
 */
const whipRateLimit = rateLimitMiddleware({
  windowMs: 60000, // 1 minute
  maxRequests: 5,
  message: 'Too many WHIP publish attempts. Please wait before trying again.'
});

/**
 * WHEP endpoint rate limiter: 30 requests per minute per IP
 */
const whepRateLimit = rateLimitMiddleware({
  windowMs: 60000, // 1 minute
  maxRequests: 30,
  message: 'Too many WHEP subscribe attempts. Please wait before trying again.'
});

module.exports = {
  rateLimitMiddleware,
  whipRateLimit,
  whepRateLimit,
  // Export for testing
  _globalLimiter: globalLimiter,
  _RateLimiter: RateLimiter,
};
