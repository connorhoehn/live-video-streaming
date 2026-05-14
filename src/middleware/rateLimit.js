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
  // In dcore mode `deps.redisMesh` is the EntityRegistryMeshAdapter which
  // exposes no `.client` (it's a CRDT-registry abstraction over dcore
  // scopes, not a Redis client). The actual Redis connection used for
  // channel-store and rate-limit lives at `deps._channelRedis` in that
  // mode. In legacy mode the two are the same RedisMeshState instance.
  // Probe both sources so the rate-limit backend engages regardless of
  // which mode the SFU is booted in.
  const sources = [
    deps && deps._channelRedis,
    deps && deps.redisMesh,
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
function rateLimitMiddleware({ windowMs, maxRequests, message = 'Too many requests', limiter, keyPrefix = 'ratelimit' }) {
  const backend = limiter || inMemorySingleton;
  return async (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    let result;
    try {
      result = await backend.check(ip, windowMs, maxRequests, keyPrefix);
    } catch (err) {
      // Redis hiccup or other backend failure — log + fall back to in-memory
      // so a transient outage doesn't unbound the limiter. Same shape contract.
      log.warn({ err: err.message, ip }, 'rate-limit backend error; falling back to in-memory');
      result = await inMemorySingleton.check(ip, windowMs, maxRequests, keyPrefix);
    }

    if (!result.allowed) {
      const retryAfter = Math.ceil(result.resetMs / 1000);
      log.warn({ ip, current: result.current, limit: result.limit, retryAfter, keyPrefix }, 'rate limit exceeded');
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
  whipRateLimit,
  whepRateLimit,
  // Export for testing
  _globalLimiter: inMemorySingleton,
  _RateLimiter: InMemoryRateLimiter,
  _InMemoryRateLimiter: InMemoryRateLimiter,
  _RedisRateLimiter: RedisRateLimiter,
};
