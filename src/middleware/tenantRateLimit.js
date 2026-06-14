/**
 * Per-tenant sliding-window rate limiter middleware — Wave 9 Layer 2.
 *
 * Wire-up is DEFERRED. See .agent/WAVE-9-PLAN.md for the routes that will
 * mount this middleware once the operator selects a tenant-extraction strategy
 * (e.g. JWT `tid` claim, X-Tenant-Id header, subdomain extraction).
 *
 * Usage (when wiring):
 *
 *   const tenantRateLimit = require('./tenantRateLimit');
 *   router.post('/some-route',
 *     tenantRateLimit({
 *       redis,
 *       limit: 200,
 *       windowSec: 60,
 *       keyExtractor: (req) => req.tenantId || null,
 *     }),
 *     handler
 *   );
 *
 * Back-compat guarantee: when no tenantId is returned by keyExtractor (or no
 * keyExtractor is provided), the middleware calls next() immediately. Requests
 * without a resolved tenant are never blocked.
 */

'use strict';

const { randomUUID } = require('crypto');
const log = require('../log').child({ subsystem: 'tenant-rate-limit' });
const metrics = require('../observability/metrics');

/**
 * Factory that returns an Express middleware implementing a per-tenant
 * sliding-window rate limiter backed by a Redis sorted set.
 *
 * @param {object}   opts
 * @param {object}   opts.redis        - RedisMeshState instance (must have .client + .connected).
 * @param {number}   [opts.limit=100]  - Max requests per tenant per window.
 * @param {number}   [opts.windowSec=60] - Sliding window duration in seconds.
 * @param {Function} [opts.keyExtractor] - (req) => tenantId string | null.
 *                                         Return null to bypass for this request.
 * @returns {Function} Express middleware (req, res, next).
 */
function tenantRateLimit({ redis, limit = 100, windowSec = 60, keyExtractor } = {}) {
  return async function tenantRateLimitMiddleware(req, res, next) {
    // Fail-open when Redis is absent or disconnected (dev / degraded mode).
    if (!redis || !redis.connected) return next();

    const tenantId = keyExtractor ? keyExtractor(req) : null;
    // No tenant resolved — bypass to maintain back-compat for non-tenanted traffic.
    if (!tenantId) return next();

    const now = Date.now();
    const windowMs = windowSec * 1000;
    const key = `tenant-rl:${tenantId}`;

    try {
      const pipeline = redis.client.multi();
      // 1. Evict expired entries.
      pipeline.zRemRangeByScore(key, 0, now - windowMs);
      // 2. Count remaining in-window entries (pre-insert).
      pipeline.zCard(key);
      // 3. Insert this request with a unique member. randomUUID() gives 122
      //    bits of entropy — same-ms collision is statistically impossible
      //    even at sustained millions of req/s per node. Math.random with 6
      //    base-36 chars would hit birthday-paradox collision (~50%) at
      //    ~46K concurrent same-ms requests, silently dropping increments.
      pipeline.zAdd(key, [{ score: now, value: `${now}-${randomUUID()}` }]);
      // 4. Refresh the key TTL so idle tenants don't linger indefinitely.
      pipeline.expire(key, windowSec + 1);

      const results = await pipeline.exec();
      // results[1] is the zCard result (count before this request's insert).
      const count = results[1] ?? 0;

      if (count >= limit) {
        metrics.incTenantRateLimitOver({ tenantId });
        res.set('Retry-After', String(windowSec));
        return res.status(429).json({
          error: 'tenant_rate_limit_exceeded',
          tenantId,
          limit,
          windowSec,
        });
      }

      metrics.incTenantRateLimitAllowed({ tenantId });
      return next();
    } catch (err) {
      log.warn({ err: err.message, tenantId }, 'tenant rate-limit middleware failed — failing open');
      return next();
    }
  };
}

module.exports = tenantRateLimit;
