/**
 * HTTP rate limiting.
 *
 * Algorithm: sliding-window log. A bucket admits at most `max` requests in
 * any `windowMs`; a refused request is not recorded and gets Retry-After =
 * time until the oldest recorded request leaves the window.
 *
 * Backends:
 *   - Redis (normal mode): one sorted set per bucket, decided atomically by
 *     WINDOW_LUA, so every pod enforces one shared budget. The Redis mesh
 *     (RedisMeshState: { connected, client }) is read on every request, so a
 *     limiter built while Redis was still connecting uses Redis once it is up.
 *   - Process memory (fallback): the same algorithm (decideWindow) in a Map.
 *     Used when no mesh is wired, the mesh is not connected, or a Redis call
 *     fails or exceeds RATE_LIMIT_REDIS_TIMEOUT_MS. The limit then holds per
 *     pod only (N pods admit up to N times the budget); a warning is logged
 *     at most once a minute while that lasts.
 *
 * Keying (rateLimitProfiles/): the client address comes from
 * clientAddress.js (RATE_LIMIT_TRUSTED_HOPS / RATE_LIMIT_TRUSTED_PROXIES);
 * identities come from verified credentials only (identity.js).
 *
 * Mount with createRouteLimiter(deps, '<route>'); route names and limits are
 * in rateLimitProfiles/profiles.js.
 *
 * Environment:
 *   RATE_LIMIT_PROFILE           production (default) | hangout-dev | legacy-ip
 *   RATE_LIMIT_TRUSTED_HOPS      see clientAddress.js (default: unset)
 *   RATE_LIMIT_TRUSTED_PROXIES   see clientAddress.js (default: unset)
 *   RATE_LIMIT_REDIS_TIMEOUT_MS  Redis decision timeout (default 250)
 */

'use strict';

const crypto = require('crypto');
const defaultLog = require('../log').child({ subsystem: 'rate-limit' });
const { clientAddress, trustFromEnv, parseTrust } = require('./rateLimitProfiles/clientAddress');
const { resolveIdentity, isServerRequest } = require('./rateLimitProfiles/identity');

const FALLBACK_WARN_INTERVAL_MS = 60_000;
const REJECT_LOG_INTERVAL_MS = 10_000;
const DEFAULT_REDIS_TIMEOUT_MS = 250;

/**
 * Reference sliding-window decision; WINDOW_LUA is the same algorithm and
 * the two must stay in step.
 *
 * @param {number[]} timestamps  recorded request times (any order)
 * @returns {{ allowed, current, limit, resetMs, kept }} `kept` is the
 *   in-window list after this decision (including `now` when allowed).
 */
function decideWindow(timestamps, { now, windowMs, max }) {
  const windowStart = now - windowMs;
  const kept = (timestamps || []).filter((t) => t > windowStart);
  if (kept.length >= max) {
    const oldest = Math.min(...kept);
    return { allowed: false, current: kept.length, limit: max, resetMs: Math.max(0, oldest + windowMs - now), kept };
  }
  kept.push(now);
  return { allowed: true, current: kept.length, limit: max, resetMs: 0, kept };
}

// KEYS[1] = bucket. ARGV = now_ms, window_ms, max, member (unique per call).
// Returns { allowed (1|0), current, reset_ms }.
const WINDOW_LUA = `
local now = tonumber(ARGV[1])
local win = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - win)
local n = redis.call('ZCARD', KEYS[1])
if n >= max then
  local reset = win
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if oldest[2] then reset = tonumber(oldest[2]) + win - now end
  if reset < 0 then reset = 0 end
  return {0, n, reset}
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], win + 1000)
return {1, n + 1, 0}
`;

function bucketName(key, keyPrefix) {
  return keyPrefix ? `${keyPrefix}:${key}` : key;
}

class InMemoryRateLimiter {
  constructor() {
    // Map<bucket, Array<timestamp>>
    this.requests = new Map();
    // .unref() so the timer never keeps a test runner alive.
    this.cleanupInterval = setInterval(() => this.cleanup(), 60000);
    if (typeof this.cleanupInterval.unref === 'function') this.cleanupInterval.unref();
  }

  cleanup() {
    const oneHourAgo = Date.now() - 3600000;
    for (const [key, timestamps] of this.requests.entries()) {
      const recent = timestamps.filter((t) => t > oneHourAgo);
      if (recent.length === 0) this.requests.delete(key);
      else this.requests.set(key, recent);
    }
  }

  check(key, windowMs, maxRequests, keyPrefix = '') {
    const name = bucketName(key, keyPrefix);
    const d = decideWindow(this.requests.get(name), { now: Date.now(), windowMs, max: maxRequests });
    this.requests.set(name, d.kept);
    const result = { allowed: d.allowed, current: d.current, limit: d.limit };
    if (!d.allowed) result.resetMs = d.resetMs;
    return result;
  }

  destroy() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }
}

/** Cluster-wide limiter: one atomic WINDOW_LUA call per decision. */
class RedisRateLimiter {
  constructor(client) {
    if (!client) throw new Error('RedisRateLimiter: client is required');
    this.client = client;
  }

  async check(key, windowMs, maxRequests, keyPrefix = 'ratelimit') {
    const now = Date.now();
    const member = `${now}-${crypto.randomBytes(6).toString('hex')}`;
    const reply = await this.client.eval(WINDOW_LUA, {
      keys: [bucketName(key, keyPrefix)],
      arguments: [String(now), String(windowMs), String(maxRequests), member],
    });
    if (!Array.isArray(reply)) throw new Error('rate-limit script returned no verdict');
    const allowed = Number(reply[0]) === 1;
    const result = { allowed, current: Number(reply[1]) || 0, limit: maxRequests };
    if (!allowed) result.resetMs = Math.max(0, Number(reply[2]) || 0);
    return result;
  }
}

// One process-wide memory backend, so every limiter instance for a route
// shares one per-pod budget when Redis is unavailable.
const inMemorySingleton = new InMemoryRateLimiter();

function redisTimeoutMs(env = process.env) {
  const n = parseInt(env.RATE_LIMIT_REDIS_TIMEOUT_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_REDIS_TIMEOUT_MS;
}

/**
 * Redis-first store with the per-pod memory fallback. `getRedis()` returns a
 * RedisMeshState-shaped mesh ({ connected, client }) or null.
 */
class RateLimitStore {
  constructor({ getRedis, memory = inMemorySingleton, timeoutMs = redisTimeoutMs(), log = defaultLog } = {}) {
    this._getRedis = typeof getRedis === 'function' ? getRedis : () => null;
    this._memory = memory;
    this._timeoutMs = timeoutMs;
    this._log = log;
    this._fallbackWarnAt = 0;
  }

  _warnFallback(reason, err) {
    const now = Date.now();
    if (now - this._fallbackWarnAt < FALLBACK_WARN_INTERVAL_MS) return;
    this._fallbackWarnAt = now;
    this._log.warn({ reason, err: err && err.message },
      'rate limiter: Redis unavailable, enforcing per-pod limits in memory (each pod admits the full budget)');
  }

  async _redisCheck(client, key, windowMs, max, keyPrefix) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`redis rate-limit call exceeded ${this._timeoutMs}ms`)), this._timeoutMs);
      if (timer.unref) timer.unref();
    });
    try {
      return await Promise.race([new RedisRateLimiter(client).check(key, windowMs, max, keyPrefix), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async check(key, windowMs, max, keyPrefix) {
    const mesh = this._getRedis();
    if (mesh) {
      if (mesh.connected && mesh.client) {
        try {
          const r = await this._redisCheck(mesh.client, key, windowMs, max, keyPrefix);
          return { ...r, backend: 'redis' };
        } catch (err) {
          this._warnFallback('redis_error', err);
        }
      } else {
        this._warnFallback('redis_disconnected');
      }
    }
    return { ...(await this._memory.check(key, windowMs, max, keyPrefix)), backend: 'memory' };
  }
}

// Metric hook: src/observability/metrics.js exports incHttpRateLimited
// (counter lvs_http_rate_limited_total, route label = the profile route
// name). Looked up lazily and optional, so a rig without prom-client still
// limits; a metrics failure never affects the request.
let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../observability/metrics'); } catch (_) { _metrics = null; }
  return _metrics;
}

function recordLimited(labels) {
  const m = metrics();
  if (m && typeof m.incHttpRateLimited === 'function') {
    try { m.incHttpRateLimited(labels); } catch (_) { /* metrics never break a request */ }
  }
}

const _rejectLogAt = new Map(); // keyPrefix -> { at, suppressed }

function logRejected(log, fields) {
  const now = Date.now();
  const st = _rejectLogAt.get(fields.keyPrefix) || { at: 0, suppressed: 0 };
  if (now - st.at < REJECT_LOG_INTERVAL_MS) {
    st.suppressed += 1;
    _rejectLogAt.set(fields.keyPrefix, st);
    return;
  }
  log.warn({ ...fields, suppressedSinceLast: st.suppressed }, 'rate limit exceeded');
  _rejectLogAt.set(fields.keyPrefix, { at: now, suppressed: 0 });
}

function reject(res, result, message) {
  const retryAfter = Math.max(1, Math.ceil(result.resetMs / 1000));
  return res.status(429)
    .set('Retry-After', String(retryAfter))
    .set('X-RateLimit-Limit', String(result.limit))
    .set('X-RateLimit-Remaining', '0')
    .set('X-RateLimit-Reset', String(Math.ceil((Date.now() + result.resetMs) / 1000)))
    .json({ error: message, retryAfter });
}

/**
 * Build a rate-limit middleware.
 *
 * @param {object} o
 * @param {number} o.windowMs, o.maxRequests   the window and its limit
 * @param {string} [o.message]                 429 body `error`
 * @param {string} [o.keyPrefix]               bucket namespace (one per route)
 * @param {Function} [o.keyStrategy]           async (req, ctx) => {key, kind} | null;
 *                                             default: client address
 * @param {number} [o.addressMax]              limit for address-keyed buckets
 * @param {{windowMs, max}} [o.ceiling]        extra per-address limit, checked first
 * @param {boolean} [o.exemptServerCredentials] skip ADMIN/OPS/service-token requests
 * @param {object} [o.trust]                   parseTrust() result (default: env)
 * @param {object} [o.channelStore]            for stream-key identities
 * @param {Function} [o.getRedis]              () => RedisMeshState | null
 * @param {object} [o.limiter]                 explicit backend (bypasses the store)
 * @param {string} [o.route]                   metric/log label (default keyPrefix)
 * @param {object} [o.log]                     logger (default module logger)
 */
function rateLimitMiddleware({
  windowMs, maxRequests, message = 'Too many requests', keyPrefix = 'ratelimit',
  keyStrategy, addressMax, ceiling, exemptServerCredentials = false,
  trust, channelStore, getRedis, limiter, route, log = defaultLog,
}) {
  const trustSetting = trust || trustFromEnv();
  const store = limiter
    ? { check: async (...args) => ({ ...(await limiter.check(...args)), backend: 'custom' }) }
    : new RateLimitStore({ getRedis, log });
  const label = route || keyPrefix;

  return async (req, res, next) => {
    try {
      if (exemptServerCredentials && isServerRequest(req)) return next();
      const address = clientAddress(req, trustSetting);
      const ctx = { address, identity: () => resolveIdentity(req, { channelStore }) };

      if (ceiling) {
        const r = await store.check(`ceiling:ip:${address}`, ceiling.windowMs, ceiling.max, keyPrefix);
        if (!r.allowed) {
          logRejected(log, { route: label, keyPrefix, keyKind: 'ceiling', address, limit: r.limit, backend: r.backend });
          recordLimited({ route: label, keyKind: 'ceiling', backend: r.backend });
          return reject(res, r, message);
        }
      }

      let bucket;
      if (typeof keyStrategy === 'function') {
        try {
          bucket = await keyStrategy(req, ctx);
        } catch (err) {
          log.warn({ err: err.message, route: label }, 'rate-limit key strategy failed; keying on client address');
          bucket = { key: `ip:${address}`, kind: 'address' };
        }
        if (!bucket) return next();
      } else {
        bucket = { key: address, kind: 'address' };
      }

      const max = bucket.kind === 'address' && addressMax ? addressMax : maxRequests;
      const result = await store.check(bucket.key, windowMs, max, keyPrefix);
      if (!result.allowed) {
        logRejected(log, { route: label, keyPrefix, keyKind: bucket.kind, bucketKey: bucket.key, current: result.current, limit: result.limit, backend: result.backend });
        recordLimited({ route: label, keyKind: bucket.kind, backend: result.backend });
        return reject(res, result, message);
      }
      res.set('X-RateLimit-Limit', String(result.limit));
      res.set('X-RateLimit-Remaining', String(Math.max(0, result.limit - result.current)));
      return next();
    } catch (err) {
      // A limiter bug must not take the route down; the route's own auth and
      // quota checks still run.
      log.error({ err: err.message, route: label }, 'rate limiter failed; admitting request');
      return next();
    }
  };
}

const _trustCache = { raw: null, trust: null };
function envTrust() {
  const raw = `${process.env.RATE_LIMIT_TRUSTED_HOPS || ''}\u0000${process.env.RATE_LIMIT_TRUSTED_PROXIES || ''}`;
  if (_trustCache.raw !== raw) {
    _trustCache.raw = raw;
    _trustCache.trust = trustFromEnv();
    defaultLog.info({ trustedProxies: _trustCache.trust.description }, 'rate limiter client-address trust');
  }
  return _trustCache.trust;
}

/**
 * Route limiter from the active profile:
 *   r.post('/:arn/participant-tokens', createRouteLimiter(deps, 'token.participant'), ...)
 *
 * deps.channelRedis   RedisMeshState shared by every pod (optional; memory
 *                     fallback without it)
 * deps.channelStore   resolves stream keys to channels (optional)
 * opts.profile / opts.envName   profile override (tests, per-mount)
 * opts.trust          { hops, proxies } override of the env trust setting
 * opts.redis          mesh override of deps.channelRedis (null = memory only)
 * opts.log            logger override
 *
 * Throws on a route name no profile defines (a typo must fail at boot, not
 * silently mount nothing). A route set to null in the active profile mounts
 * a pass-through.
 */
function createRouteLimiter(deps, routeName, opts = {}) {
  const { resolveProfile, ROUTES } = require('./rateLimitProfiles/profiles');
  const { getStrategy } = require('./rateLimitProfiles/keyStrategies');
  if (!ROUTES.includes(routeName)) {
    throw new Error(`createRouteLimiter: unknown rate-limit route '${routeName}' (known: ${ROUTES.join(', ')})`);
  }
  const profile = opts.profile || resolveProfile({ envName: opts.envName });
  const routeCfg = profile.routes && profile.routes[routeName];
  if (!routeCfg) return (req, res, next) => next();
  const keyStrategy = getStrategy(routeCfg.key);
  if (!keyStrategy) throw new Error(`createRouteLimiter: route '${routeName}' names unknown key strategy '${routeCfg.key}'`);
  const d = deps || {};
  const mesh = Object.prototype.hasOwnProperty.call(opts, 'redis') ? opts.redis : undefined;
  return rateLimitMiddleware({
    windowMs: routeCfg.windowMs,
    maxRequests: routeCfg.max,
    addressMax: routeCfg.addressMax,
    ceiling: routeCfg.ceiling,
    message: routeCfg.message || 'Too many requests',
    keyPrefix: `ratelimit:${routeName}`,
    route: routeName,
    keyStrategy,
    exemptServerCredentials: Boolean(profile.exempt && profile.exempt.serverCredentials),
    trust: opts.trust ? parseTrust(opts.trust) : envTrust(),
    channelStore: d.channelStore,
    getRedis: () => (mesh !== undefined ? mesh : (d.channelRedis || null)),
    log: opts.log,
  });
}

module.exports = {
  rateLimitMiddleware,
  createRouteLimiter,
  decideWindow,
  WINDOW_LUA,
  RateLimitStore,
  // Exported for tests
  _globalLimiter: inMemorySingleton,
  _RateLimiter: InMemoryRateLimiter,
  _InMemoryRateLimiter: InMemoryRateLimiter,
  _RedisRateLimiter: RedisRateLimiter,
};
