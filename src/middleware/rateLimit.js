/**
 * Rate limiter middleware for WHIP/WHEP endpoints.
 *
 * Two backends:
 *   - In-memory (default): per-process Map<IP, Array<timestamp>>. Simple,
 *     no dependencies, but cluster-incorrect — N pods → N × limit
 *     effective ceiling per IP. Kept as fallback for dev / no-Redis setups.
 *   - Redis (preferred for production): Redis sorted set per IP, cluster-wide
 *     sliding window. Used when deps.redisMesh.client is available.
 *
 * The factory `createRateLimit({ deps, ... })` picks Redis when available
 * and falls back to the in-memory singleton otherwise. The middleware
 * shape and 429 response semantics are identical across both backends.
 *
 * Task hub#1032: prevent resource exhaustion by malicious clients creating
 * unlimited transports. Per-IP limits default to 5 WHIP/min, 30 WHEP/min.
 *
 * Environment overrides (parsed as integers; invalid values fall back to the
 * defaults below):
 *   WHIP_RATE_LIMIT_MAX  — max WHIP requests per IP per 60s window (default 5)
 *   WHEP_RATE_LIMIT_MAX  — max WHEP requests per IP per 60s window (default 30)
 */

const log = require('../log').child({ subsystem: 'rate-limit' });

class InMemoryRateLimiter {
  constructor() {
    // Map<IP, Array<timestamp>>
    this.requests = new Map();
    // Cleanup interval to prevent memory leak. .unref() so the timer
    // doesn't keep the Node event loop alive — important for test
    // runners that import this module and don't explicitly destroy()
    // the singleton.
    this.cleanupInterval = setInterval(() => this.cleanup(), 60000);
    if (typeof this.cleanupInterval.unref === 'function') {
      this.cleanupInterval.unref();
    }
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

  // Sync (no I/O). The middleware uses `await backend.check(...)` so this
  // composes cleanly with the async RedisRateLimiter — await on a non-Promise
  // resolves immediately.
  check(ip, windowMs, maxRequests, _keyPrefix = '') {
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

/**
 * Cluster-wide sliding-window rate limiter backed by Redis sorted sets.
 *
 * Key shape: `<keyPrefix>:<ip>` (e.g. `ratelimit:whip:1.2.3.4`).
 * Stored entries are `{score: nowMs, value: nowMs-rand}` — score is the
 * authoritative timestamp; value uniqueness prevents zAdd dedup when two
 * requests arrive at the same millisecond.
 *
 * Race: a small window exists between the zCard check and the zAdd where
 * concurrent same-IP requests can both pass. The bounded slop is
 * `concurrent-checks` per IP per second. For 5-req/min limits this is
 * acceptable; for tighter guarantees, port to a Lua script that does
 * cleanup + count + (conditional) add atomically.
 */
class RedisRateLimiter {
  constructor(client) {
    if (!client) throw new Error('RedisRateLimiter: client is required');
    this.client = client;
  }

  async check(ip, windowMs, maxRequests, keyPrefix = 'ratelimit') {
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    const windowStart = now - windowMs;

    // Step 1: cleanup expired entries + count remaining (atomic via multi).
    const cleanup = this.client.multi();
    cleanup.zRemRangeByScore(key, '-inf', windowStart);
    cleanup.zCard(key);
    const cleanupResult = await cleanup.exec();
    const count = Number(cleanupResult[1]) || 0;

    if (count >= maxRequests) {
      // Over limit — compute retry-after from the oldest in-window entry.
      let resetMs = windowMs;
      try {
        const oldest = await this.client.zRange(key, 0, 0, { BY: 'SCORE' });
        if (oldest && oldest.length > 0) {
          const oldestScore = parseInt(String(oldest[0]).split('-')[0], 10);
          if (Number.isFinite(oldestScore)) {
            resetMs = Math.max(0, oldestScore + windowMs - now);
          }
        }
      } catch (_) { /* fall back to windowMs */ }
      return { allowed: false, resetMs, current: count, limit: maxRequests };
    }

    // Step 2: record this request + refresh TTL.
    const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;
    const add = this.client.multi();
    add.zAdd(key, [{ score: now, value: member }]);
    add.expire(key, Math.ceil(windowMs / 1000) + 1);
    await add.exec();

    return { allowed: true, current: count + 1, limit: maxRequests };
  }
}

// Singleton in-memory backend used when Redis isn't wired or after a
// Redis error to keep the limiter functional rather than fail-open.
const inMemorySingleton = new InMemoryRateLimiter();

function pickBackend(deps) {
  // deps.channelRedis is the raw RedisMeshState (channel metadata + rate limits).
  // deps.redisMesh is EntityRegistryMeshAdapter (no .client) after cluster init.
  // Always use channelRedis here; fall back to in-memory if unavailable.
  const sources = [
    deps && deps.channelRedis,
  ];
  for (const src of sources) {
    if (!src) continue;
    if (src.client && src.connected) {
      try {
        return new RedisRateLimiter(src.client);
      } catch (err) {
        log.warn({ err: err.message }, 'failed to construct Redis rate limiter; trying next source');
      }
    }
  }
  log.debug('no connected Redis client; rate limiter using in-memory fallback');
  return inMemorySingleton;
}

/**
 * Create a rate limiting middleware
 * @param {object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.maxRequests - Max requests per window
 * @param {string} options.message - Error message
 * @param {object} [options.limiter] - Backend (defaults to in-memory singleton)
 * @param {string} [options.keyPrefix] - Redis key namespace ('ratelimit:whip' / 'ratelimit:whep')
 * @returns {Function} Express middleware
 */
function rateLimitMiddleware({ windowMs, maxRequests, message = 'Too many requests', limiter, keyPrefix = 'ratelimit', keyStrategy }) {
  const backend = limiter || inMemorySingleton;
  return async (req, res, next) => {
    // v3.1 — keyStrategy lets the caller choose how to derive the
    // bucket: by IP (legacy), by JWT mid (warm-path identity), by
    // transportId (PATCH per-resource), etc. Returning null skips the
    // gate — used by `cold-or-warm` so authenticated requests pass
    // straight through this middleware (a sibling middleware applies
    // the warm-path limit).
    let bucketKey;
    if (typeof keyStrategy === 'function') {
      try { bucketKey = keyStrategy(req); }
      catch (err) {
        log.warn({ err: err.message }, 'rate-limit keyStrategy threw; defaulting to ip');
        bucketKey = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
      }
      if (bucketKey === null || bucketKey === undefined) {
        return next();
      }
    } else {
      bucketKey = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
    }
    let result;
    try {
      result = await backend.check(bucketKey, windowMs, maxRequests, keyPrefix);
    } catch (err) {
      // Redis hiccup or other backend failure — log + fall back to in-memory
      // so a transient outage doesn't unbound the limiter. Same shape contract.
      log.warn({ err: err.message, bucketKey }, 'rate-limit backend error; falling back to in-memory');
      result = await inMemorySingleton.check(bucketKey, windowMs, maxRequests, keyPrefix);
    }

    if (!result.allowed) {
      const retryAfter = Math.ceil(result.resetMs / 1000);
      log.warn({ bucketKey, current: result.current, limit: result.limit, retryAfter, keyPrefix }, 'rate limit exceeded');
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

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Factory: WHIP rate limiter, picks Redis backend when `deps.redisMesh.client`
 * is available, in-memory otherwise. Defaults to 5 reqs / IP / 60s.
 */
function createWhipRateLimit(deps) {
  return rateLimitMiddleware({
    windowMs: 60000,
    maxRequests: envInt('WHIP_RATE_LIMIT_MAX', 5),
    message: 'Too many WHIP publish attempts. Please wait before trying again.',
    limiter: pickBackend(deps),
    keyPrefix: 'ratelimit:whip',
  });
}

/**
 * Factory: WHEP rate limiter, picks Redis backend when `deps.redisMesh.client`
 * is available, in-memory otherwise. Defaults to 30 reqs / IP / 60s.
 */
function createWhepRateLimit(deps) {
  return rateLimitMiddleware({
    windowMs: 60000,
    maxRequests: envInt('WHEP_RATE_LIMIT_MAX', 30),
    message: 'Too many WHEP subscribe attempts. Please wait before trying again.',
    limiter: pickBackend(deps),
    keyPrefix: 'ratelimit:whep',
  });
}

/**
 * v3.1 — route-level limiter factory. Replaces the per-route
 * createWhipRateLimit / createWhepRateLimit pair with a generic
 * `createRouteLimiter(deps, routeName)` that resolves the limit from
 * the active RateLimitProfile. Mount it like:
 *   r.post('/:arn/whip', createRouteLimiter(deps, 'whip.cold'), createRouteLimiter(deps, 'whip.warm'), handler)
 *
 * Per Agent 1 audit, BOTH cold and warm gates can be mounted on the
 * same WHIP route: the cold gate uses `cold-or-warm` keyStrategy which
 * returns null (skip) for authenticated requests, so each request
 * passes through exactly one of the two limits.
 *
 * Returns a no-op middleware when the route is configured as `null` in
 * the profile (e.g. PATCH gates absent in legacy-ip).
 */
function createRouteLimiter(deps, routeName, opts) {
  const { resolveProfile } = require('./rateLimitProfiles/profiles');
  const { getStrategy } = require('./rateLimitProfiles/keyStrategies');
  // Profile resolved at middleware-build time. Per-channel overrides
  // happen via a different code path (channel-aware limiter would
  // resolve at request-time using deps.channelStore — out of scope for
  // initial cut; channel-level overrides land in a follow-up so this
  // initial change is reviewable).
  const profile = (opts && opts.profile) || resolveProfile({ envName: opts && opts.envName });
  const routeCfg = profile.routes && profile.routes[routeName];
  if (!routeCfg) {
    // Route disabled in this profile (e.g. legacy-ip has null PATCH).
    return (req, res, next) => next();
  }
  const keyStrategy = getStrategy(routeCfg.key);
  if (!keyStrategy) {
    log.warn({ routeName, key: routeCfg.key }, 'rateLimit: unknown keyStrategy; mounting no-op');
    return (req, res, next) => next();
  }
  return rateLimitMiddleware({
    windowMs: routeCfg.windowMs,
    maxRequests: routeCfg.max,
    message: routeCfg.message || 'Too many requests',
    limiter: pickBackend(deps),
    keyPrefix: `ratelimit:${routeName}`,
    keyStrategy,
  });
}

// Legacy module-level middlewares — in-memory only. Kept for the test suite
// and any caller still importing the named exports. New routes should call
// the factories above so production deployments benefit from the Redis
// cluster-wide backend.
const whipRateLimit = rateLimitMiddleware({
  windowMs: 60000,
  maxRequests: envInt('WHIP_RATE_LIMIT_MAX', 5),
  message: 'Too many WHIP publish attempts. Please wait before trying again.',
  keyPrefix: 'ratelimit:whip',
});

const whepRateLimit = rateLimitMiddleware({
  windowMs: 60000,
  maxRequests: envInt('WHEP_RATE_LIMIT_MAX', 30),
  message: 'Too many WHEP subscribe attempts. Please wait before trying again.',
  keyPrefix: 'ratelimit:whep',
});

module.exports = {
  rateLimitMiddleware,
  createWhipRateLimit,
  createWhepRateLimit,
  createRouteLimiter,
  whipRateLimit,
  whepRateLimit,
  // Export for testing
  _globalLimiter: inMemorySingleton,
  _RateLimiter: InMemoryRateLimiter,
  _InMemoryRateLimiter: InMemoryRateLimiter,
  _RedisRateLimiter: RedisRateLimiter,
};
