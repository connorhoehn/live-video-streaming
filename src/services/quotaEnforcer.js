// Quota enforcement: concurrent stream and viewer limits per account.
// Uses distributed-core RateLimiter for rate-based checks and Redis counters
// for cross-pod aggregation of concurrent streams and viewers.

const log = require('../log').child({ subsystem: 'quota-enforcer' });

const DEFAULT_QUOTAS = {
  MAX_CONCURRENT_STREAMS: parseInt(process.env.MAX_CONCURRENT_STREAMS) || 50,
  MAX_VIEWERS_PER_CHANNEL: parseInt(process.env.MAX_VIEWERS_PER_CHANNEL) || 10000,
  MAX_INGEST_BITRATE: parseInt(process.env.MAX_INGEST_BITRATE) || 8500 // kbps
};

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
   * Increment concurrent stream counter
   * @param {string} account - Account identifier
   * @returns {Promise<number>} New count
   */
  async incrementStreams(account = 'default') {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      const key = `quota:streams:${account}`;
      const count = await this.redis.client.incr(key);
      // W6 — TTL backstop. Any leak that escapes the explicit decrement
      // path eventually drains. 6h is well above any legitimate session
      // length (mediasoup pods restart on much shorter cadence) so this
      // can only delete stale keys.
      try { await this.redis.client.expire(key, 21600); } catch (_) {}
      log.debug({ account, count }, 'stream counter incremented');
      return count;
    } catch (err) {
      log.error({ err: err.message, account }, 'incrementStreams failed');
      return 0;
    }
  }

  /**
   * Decrement concurrent stream counter
   * @param {string} account - Account identifier
   * @returns {Promise<number>} New count
   */
  async decrementStreams(account = 'default') {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      const key = `quota:streams:${account}`;
      const count = await this.redis.client.decr(key);
      // Ensure count doesn't go negative
      if (count < 0) {
        await this.redis.client.set(key, '0');
        return 0;
      }
      log.debug({ account, count }, 'stream counter decremented');
      return count;
    } catch (err) {
      log.error({ err: err.message, account }, 'decrementStreams failed');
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
      const count = await this.redis.client.incr(key);
      // W6 — TTL backstop (see incrementStreams). 6 hours; viewer sessions
      // never legitimately span that long without being recounted on
      // reconnect.
      try { await this.redis.client.expire(key, 21600); } catch (_) {}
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
      const count = await this.redis.client.decr(key);
      if (count < 0) {
        await this.redis.client.set(key, '0');
        return 0;
      }
      log.debug({ arn, count }, 'viewer counter decremented');
      return count;
    } catch (err) {
      log.error({ err: err.message, arn }, 'decrementViewers failed');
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

      return {
        account,
        streams: {
          current: parseInt(streamCount, 10) || 0,
          limit: this.getEffectiveQuota(account, 'MAX_CONCURRENT_STREAMS')
        },
        viewers: {
          perChannel: viewers,
          limit: this.getEffectiveQuota(account, 'MAX_VIEWERS_PER_CHANNEL')
        }
      };
    } catch (err) {
      log.error({ err: err.message, account }, 'getUsage failed');
      return { streams: { current: 0, limit: 0 }, viewers: { perChannel: {}, limit: 0 } };
    }
  }
}

module.exports = QuotaEnforcer;
