// Quota enforcement: concurrent stream and viewer limits per account.
// Uses distributed-core RateLimiter for rate-based checks and Redis counters
// for cross-pod aggregation of concurrent streams and viewers.

const log = require('../log').child({ subsystem: 'quota-enforcer' });

const DEFAULT_QUOTAS = {
  MAX_CONCURRENT_STREAMS: parseInt(process.env.MAX_CONCURRENT_STREAMS) || 50,
  MAX_VIEWERS_PER_CHANNEL: parseInt(process.env.MAX_VIEWERS_PER_CHANNEL) || 10000,
  MAX_INGEST_BITRATE: parseInt(process.env.MAX_INGEST_BITRATE) || 8500 // kbps
};

// TTL backstop applied on every increment. 6h is well above any legitimate
// session length (mediasoup pods restart on much shorter cadence) so this
// can only delete stale keys, never live ones.
const QUOTA_KEY_TTL_SEC = 21600;

// Atomic INCR + EXPIRE in a single round-trip. Previously these were two
// commands and an EXPIRE failure (or a process exit between them) could
// leave a counter without TTL — meaning a single key leak would persist
// across pod restarts. Using a Lua script ensures both apply together.
//
// KEYS[1] = counter key
// ARGV[1] = TTL seconds
// returns: new counter value
const INCR_WITH_TTL_LUA = "local v = redis.call('INCR', KEYS[1])\n"
  + "redis.call('EXPIRE', KEYS[1], ARGV[1])\n"
  + "return v";

// Atomic decrement-with-floor. The naïve DECR + (if<0 then SET 0) pattern
// races against concurrent INCR — operation interleaving can swallow a
// legitimate increment (DECR drops to -1, INCR brings to 0, SET clobbers
// to 0 → lost +1). Single Lua script removes the race.
//
// KEYS[1] = counter key
// returns: new counter value (always >= 0)
const DECR_WITH_FLOOR_LUA = "local v = redis.call('DECR', KEYS[1])\n"
  + "if v < 0 then\n"
  + "  redis.call('SET', KEYS[1], 0)\n"
  + "  return 0\n"
  + "end\n"
  + "return v";

class QuotaEnforcer {
  constructor({ redisMesh, rateLimiter = null, accountLimits = null }) {
    this.redis = redisMesh;
    this.rateLimiter = rateLimiter;
    this.quotas = { ...DEFAULT_QUOTAS };
    // Per-account overrides: account -> { MAX_CONCURRENT_STREAMS?, MAX_VIEWERS_PER_CHANNEL? }
    // In-memory overrides set via setAccountQuota() — kept for back-compat
    // with callers that program quotas at startup.
    this.accountOverrides = new Map();
    // Persistent per-account override service (Block 23). Reads from a Redis
    // hash so a multi-tenant operator can give different customers different
    // limits at runtime via the /api/admin/quotas API. May be null in
    // single-tenant / no-Redis deployments — in that case only the in-memory
    // map and env defaults apply.
    this.accountLimits = accountLimits;
  }

  /**
   * Set quota limits for a specific account
   * @param {string} account - Account identifier
   * @param {object} limits - Quota limits to override
   */
  setAccountQuota(account, limits) {
    this.accountOverrides.set(account, { ...limits });
    log.info({ account, limits }, 'account quota override set');
  }

  /**
   * Get effective quota for an account (synchronous form — env default +
   * in-memory override map only). Used by tests and the legacy callers.
   * @param {string} account - Account identifier
   * @param {string} quota - Quota name
   * @returns {number} Effective limit
   */
  getEffectiveQuota(account, quota) {
    const override = this.accountOverrides.get(account);
    if (override && override[quota] !== undefined) {
      return override[quota];
    }
    return this.quotas[quota] || 0;
  }

  /**
   * Async resolution that ALSO consults the persistent AccountLimitsService
   * (Redis-backed). Precedence (highest to lowest):
   *   1. AccountLimitsService override (Redis hash; set via admin API)
   *   2. In-memory override map (setAccountQuota)
   *   3. Env default
   * Returns 0 when neither a persistent nor in-memory override is set AND
   * the env default is 0 (which the existing API treats as "unlimited").
   */
  async resolveQuota(account, quotaName) {
    // Map the persistent service's field names onto the legacy quota names.
    const fieldMap = {
      MAX_CONCURRENT_STREAMS: 'maxConcurrentStreams',
      MAX_VIEWERS_PER_CHANNEL: 'maxViewersPerChannel'
    };
    if (this.accountLimits && fieldMap[quotaName]) {
      try {
        const persistent = await this.accountLimits.getLimits(account);
        if (persistent && persistent[fieldMap[quotaName]] !== undefined) {
          return persistent[fieldMap[quotaName]];
        }
      } catch (err) {
        log.warn({ err: err.message, account, quotaName }, 'accountLimits.getLimits failed; falling back');
      }
    }
    return this.getEffectiveQuota(account, quotaName);
  }

  /**
   * Run a Lua script and coerce the reply to a Number. Tries the node-redis
   * v5 signature first (`eval(script, { keys, arguments })`); falls back to
   * the legacy positional ioredis form. If EVAL itself is unavailable (test
   * shims that only stub INCR/DECR), throws so the caller's catch logs it.
   * @private
   */
  async _evalNumber(script, keys, args) {
    const client = this.redis.client;
    if (typeof client.eval !== 'function') {
      throw new Error('redis client does not support eval');
    }
    let reply;
    try {
      reply = await client.eval(script, { keys, arguments: args });
    } catch (e) {
      // ioredis: client.eval(script, numkeys, key1, ..., arg1, ...)
      reply = await client.eval(script, keys.length, ...keys, ...args);
    }
    const n = typeof reply === 'number' ? reply : parseInt(reply, 10);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * Check if concurrent stream limit would be exceeded
   * @param {string} account - Account identifier (default 'default')
   * @returns {Promise<{allowed: boolean, current: number, limit: number}>}
   */
  async checkConcurrentStreams(account = 'default') {
    try {
      const limit = await this.resolveQuota(account, 'MAX_CONCURRENT_STREAMS');
      if (limit === 0) return { allowed: true, current: 0, limit: 0 }; // unlimited

      if (!this.redis || !this.redis.connected) {
        log.warn('Redis not available, allowing stream (no quota enforcement)');
        return { allowed: true, current: 0, limit };
      }

      const key = `quota:streams:${account}`;
      const current = await this.redis.client.get(key);
      const count = parseInt(current, 10) || 0;

      if (count >= limit) {
        log.info({ account, current: count, limit }, 'concurrent stream limit exceeded');
        return { allowed: false, current: count, limit };
      }

      return { allowed: true, current: count, limit };
    } catch (err) {
      log.error({ err: err.message, account }, 'checkConcurrentStreams failed');
      return { allowed: true, current: 0, limit: 0 }; // fail open
    }
  }

  /**
   * Increment concurrent stream counter. Atomic INCR + EXPIRE in a single
   * Lua round-trip so the TTL backstop is *always* applied on the first
   * increment — previously, an EXPIRE failure (Redis blip, command queue
   * drain on disconnect) could leave a freshly created key TTL-less, in
   * which case any decrement leak would persist forever.
   * @param {string} account - Account identifier
   * @returns {Promise<number>} New count
   */
  async incrementStreams(account = 'default') {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      const key = `quota:streams:${account}`;
      const count = await this._evalNumber(INCR_WITH_TTL_LUA, [key], [String(QUOTA_KEY_TTL_SEC)]);
      log.debug({ account, count }, 'stream counter incremented');
      return count;
    } catch (err) {
      log.error({ err: err.message, account }, 'incrementStreams failed');
      return 0;
    }
  }

  /**
   * Decrement concurrent stream counter. Atomic decrement-with-floor via
   * Lua: the prior `DECR; if<0 SET 0` two-step lost concurrent increments
   * under contention (race: DECR 0→-1, INCR -1→0, SET clobbers to 0 →
   * the +1 was eaten). Single script removes the race so the counter can
   * no longer drift NEGATIVE under normal contention. It can still drift
   * POSITIVE if call-sites forget to decrement on a failure path; the
   * TTL backstop applied by incrementStreams is the safety net for that.
   *
   * If Redis throws mid-call (disconnect), we explicitly log at WARN so
   * operators see decrement-failure leaks instead of having them swallowed
   * silently by the catch block.
   * @param {string} account - Account identifier
   * @returns {Promise<number>} New count
   */
  async decrementStreams(account = 'default') {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      const key = `quota:streams:${account}`;
      const count = await this._evalNumber(DECR_WITH_FLOOR_LUA, [key], []);
      log.debug({ account, count }, 'stream counter decremented');
      return count;
    } catch (err) {
      // Elevated to WARN — every failed decrement is a permanent quota
      // leak on this counter until the TTL backstop fires (6h). Operators
      // need to see these to correlate with Redis incidents.
      log.warn({ err: err.message, account }, 'decrementStreams failed — counter may now leak by 1');
      return 0;
    }
  }

  /**
   * Check if viewer limit for a channel would be exceeded
   * @param {string} arn - Channel ARN
   * @param {string} account - Account identifier
   * @returns {Promise<{allowed: boolean, current: number, limit: number}>}
   */
  async checkViewerLimit(arn, account = 'default') {
    try {
      const limit = await this.resolveQuota(account, 'MAX_VIEWERS_PER_CHANNEL');
      if (limit === 0) return { allowed: true, current: 0, limit: 0 }; // unlimited

      if (!this.redis || !this.redis.connected) {
        log.warn('Redis not available, allowing viewer (no quota enforcement)');
        return { allowed: true, current: 0, limit };
      }

      const key = `quota:viewers:${arn}`;
      const current = await this.redis.client.get(key);
      const count = parseInt(current, 10) || 0;

      if (count >= limit) {
        log.info({ arn, account, current: count, limit }, 'viewer limit exceeded');
        return { allowed: false, current: count, limit };
      }

      return { allowed: true, current: count, limit };
    } catch (err) {
      log.error({ err: err.message, arn, account }, 'checkViewerLimit failed');
      return { allowed: true, current: 0, limit: 0 }; // fail open
    }
  }

  /**
   * Increment viewer counter for a channel
   * @param {string} arn - Channel ARN
   * @returns {Promise<number>} New count
   */
  async incrementViewers(arn) {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      const key = `quota:viewers:${arn}`;
      // Atomic INCR + EXPIRE — see incrementStreams for the race the Lua
      // script defends against.
      const count = await this._evalNumber(INCR_WITH_TTL_LUA, [key], [String(QUOTA_KEY_TTL_SEC)]);
      log.debug({ arn, count }, 'viewer counter incremented');
      return count;
    } catch (err) {
      log.error({ err: err.message, arn }, 'incrementViewers failed');
      return 0;
    }
  }

  /**
   * Decrement viewer counter for a channel
   * @param {string} arn - Channel ARN
   * @returns {Promise<number>} New count
   */
  async decrementViewers(arn) {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      const key = `quota:viewers:${arn}`;
      // Atomic decrement-with-floor — see decrementStreams for the race.
      const count = await this._evalNumber(DECR_WITH_FLOOR_LUA, [key], []);
      log.debug({ arn, count }, 'viewer counter decremented');
      return count;
    } catch (err) {
      log.warn({ err: err.message, arn }, 'decrementViewers failed — viewer count may now leak by 1');
      return 0;
    }
  }

  /**
   * Get quota usage stats for an account
   * @param {string} account - Account identifier
   * @returns {Promise<object>} Usage stats
   */
  async getUsage(account = 'default') {
    try {
      if (!this.redis || !this.redis.connected) {
        return { streams: 0, viewers: {} };
      }

      const streamKey = `quota:streams:${account}`;
      const streamCount = await this.redis.client.get(streamKey);

      // Get all viewer counters (expensive, for admin view only)
      const viewerKeys = await this.redis.client.keys('quota:viewers:*');
      const viewers = {};
      for (const key of viewerKeys) {
        const arn = key.replace('quota:viewers:', '');
        const count = await this.redis.client.get(key);
        viewers[arn] = parseInt(count, 10) || 0;
      }

      // Use the async resolveQuota path so per-account overrides set via
      // the persistent AccountLimitsService (Block 23) show up in admin
      // dashboards — otherwise getUsage reports the env default for any
      // account that has a Redis-hash override.
      const [streamLimit, viewerLimit] = await Promise.all([
        this.resolveQuota(account, 'MAX_CONCURRENT_STREAMS'),
        this.resolveQuota(account, 'MAX_VIEWERS_PER_CHANNEL'),
      ]);
      return {
        account,
        streams: {
          current: parseInt(streamCount, 10) || 0,
          limit: streamLimit
        },
        viewers: {
          perChannel: viewers,
          limit: viewerLimit
        }
      };
    } catch (err) {
      log.error({ err: err.message, account }, 'getUsage failed');
      return { streams: { current: 0, limit: 0 }, viewers: { perChannel: {}, limit: 0 } };
    }
  }
}

module.exports = QuotaEnforcer;
