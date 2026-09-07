const log = require('../log').child({ subsystem: 'viewer-tracker' });

/**
 * ViewerTracker - Track concurrent viewers per channel
 *
 * Counts:
 * - WHEP consumers (WebRTC viewers)
 * - HLS viewers (tracked via playback token sessionId or segment request rate)
 *
 * Exposes ConcurrentViews metric for Prometheus, CloudWatch, and API.
 */
class ViewerTracker {
  /**
   * @param {object} config
   * @param {object} config.redis - Redis client
   * @param {object} [config.transportManager] - mediasoup transport manager
   * @param {number} [config.ttlSeconds=300] - TTL for viewer entries (5min default)
   */
  constructor(config) {
    this.redis = config.redis;
    this.transportManager = config.transportManager;
    this.ttlSeconds = config.ttlSeconds || 300;

    // Local cache: arn -> Set<viewerId>
    this.localViewers = new Map();
  }

  /**
   * The raw node-redis client this class was written against.
   *
   * app.js hands us `channelRedis`, which is a RedisMeshState — a domain
   * wrapper with registerStream/getActiveStreams and no `get` or `incr` on it
   * at all. So every call in here threw "this.redis.get is not a function":
   * the counter was never incremented on join, never decremented on leave,
   * and never read. A live channel with an audience reported "0 watching",
   * which for a broadcast feature is the one number that matters.
   *
   * Resolved per call rather than cached, because RedisMeshState replaces its
   * `client` on reconnect and a captured reference would go stale.
   *
   * @returns {object|null} the client, or null when Redis is unavailable
   */
  get _redis() {
    const r = this.redis;
    if (!r) return null;
    if (typeof r.incr === 'function') return r;      // already a raw client
    if (r.client && typeof r.client.incr === 'function') return r.client;
    return null;
  }

  /**
   * Track a new viewer
   * @param {string} arn - Channel ARN
   * @param {string} viewerId - Unique viewer ID (sessionId, consumerId, etc.)
   * @param {string} [type='whep'] - Viewer type: 'whep' or 'hls'
   */
  async addViewer(arn, viewerId, type = 'whep') {
    if (!this._redis) return;
    try {
      // Add to local cache
      if (!this.localViewers.has(arn)) {
        this.localViewers.set(arn, new Set());
      }
      this.localViewers.get(arn).add(viewerId);

      // Increment Redis counter
      const key = `viewers:${arn}`;
      await this._redis.incr(key);
      await this._redis.expire(key, this.ttlSeconds);

      // Track individual viewer with TTL
      const viewerKey = `viewer:${arn}:${viewerId}`;
      await this._redis.setEx(viewerKey, this.ttlSeconds, type);

      log.debug({ arn, viewerId, type }, 'viewer added');
    } catch (err) {
      log.error({ err: err.message, arn, viewerId }, 'failed to add viewer');
    }
  }

  /**
   * Remove a viewer
   * @param {string} arn - Channel ARN
   * @param {string} viewerId - Unique viewer ID
   */
  async removeViewer(arn, viewerId) {
    if (!this._redis) return;
    try {
      // Remove from local cache
      const viewers = this.localViewers.get(arn);
      if (viewers) {
        viewers.delete(viewerId);
        if (viewers.size === 0) {
          this.localViewers.delete(arn);
        }
      }

      // Check if viewer exists before decrementing
      const viewerKey = `viewer:${arn}:${viewerId}`;
      const exists = await this._redis.get(viewerKey);
      if (exists) {
        await this._redis.del(viewerKey);

        // Decrement Redis counter
        const key = `viewers:${arn}`;
        const count = await this._redis.decr(key);

        // Clean up counter if it reaches 0
        if (count <= 0) {
          await this._redis.del(key);
        }

        log.debug({ arn, viewerId }, 'viewer removed');
      }
    } catch (err) {
      log.error({ err: err.message, arn, viewerId }, 'failed to remove viewer');
    }
  }

  /**
   * Get concurrent viewer count for a channel
   * @param {string} arn - Channel ARN
   * @returns {Promise<number>} Viewer count
   */
  async getViewerCount(arn) {
    if (!this._redis) return 0;
    try {
      const key = `viewers:${arn}`;
      const count = await this._redis.get(key);
      return parseInt(count, 10) || 0;
    } catch (err) {
      log.error({ err: err.message, arn }, 'failed to get viewer count');
      return 0;
    }
  }

  /**
   * Get viewer counts for all channels.
   *
   * Uses SCAN + pipelined MGET instead of KEYS + N serial GETs. KEYS is
   * O(total keyspace) and blocks Redis — at scale it becomes a sustained
   * pod-killer. SCAN paginates with COUNT=1000 and pipelines the value
   * lookups per page (1 RTT per page instead of N).
   *
   * @returns {Promise<Map<string, number>>} Map of arn -> count
   */
  async getAllViewerCounts() {
    const counts = new Map();
    if (!this._redis) return counts;
    try {
      // node-redis v4: scanIterator yields keys lazily.
      const iter = this._redis.scanIterator({ MATCH: 'viewers:*', COUNT: 1000 });
      let batch = [];
      const flush = async () => {
        if (!batch.length) return;
        // node-redis MGET takes a list of keys, returns array of values.
        const values = await this._redis.mGet(batch);
        for (let i = 0; i < batch.length; i++) {
          const arn = batch[i].replace('viewers:', '');
          counts.set(arn, parseInt(values[i], 10) || 0);
        }
        batch = [];
      };
      for await (const key of iter) {
        batch.push(key);
        if (batch.length >= 1000) await flush();
      }
      await flush();
    } catch (err) {
      log.error({ err: err.message }, 'failed to get all viewer counts');
    }
    return counts;
  }

  /**
   * Refresh TTL for active viewers (called periodically).
   *
   * Pipelines all EXPIREs in a single multi() round-trip. Drops the
   * per-viewer GET — TTLs are advisory; if a viewer has already expired
   * in Redis the blind EXPIRE is a no-op (returns 0). At 100K viewers ×
   * 10K arns the prior code did 1M serial round-trips every 60s; this
   * collapses to ~1 RTT regardless of viewer count.
   *
   * NOTE: the previous loop also lazily-evicted stale viewers from
   * `this.localViewers`. We preserve that by relying on EXPIRE's return
   * value (0 = key didn't exist → drop locally; 1 = key existed → keep).
   */
  async refreshTTLs() {
    if (this.localViewers.size === 0 || !this._redis) return;
    try {
      const pipe = this._redis.multi();
      // Build a parallel index so we can correlate each EXPIRE reply to
      // its (arn, viewerId) tuple after exec().
      const index = [];
      for (const [arn, viewerIds] of this.localViewers.entries()) {
        for (const viewerId of viewerIds) {
          pipe.expire(`viewer:${arn}:${viewerId}`, this.ttlSeconds);
          index.push({ arn, viewerId, kind: 'viewer' });
        }
        if (viewerIds.size > 0) {
          pipe.expire(`viewers:${arn}`, this.ttlSeconds);
          index.push({ arn, viewerId: null, kind: 'counter' });
        }
      }
      const replies = await pipe.exec();
      // Drop locally-cached viewers whose Redis key had already expired.
      // node-redis v4 multi().exec() returns raw replies (0 or 1 for EXPIRE).
      for (let i = 0; i < index.length; i++) {
        const entry = index[i];
        if (entry.kind !== 'viewer') continue;
        const reply = replies[i];
        const existed = typeof reply === 'number' ? reply : Number(reply) || 0;
        if (!existed) {
          const set = this.localViewers.get(entry.arn);
          if (set) set.delete(entry.viewerId);
        }
      }
    } catch (err) {
      log.error({ err: err.message }, 'failed to refresh TTLs');
    }
  }

  /**
   * Start TTL refresh loop
   * @param {number} [intervalMs=60000] - Refresh interval (default 1 minute)
   */
  startTTLRefresh(intervalMs = 60000) {
    if (this._ttlInterval) return;
    this._ttlInterval = setInterval(() => {
      this.refreshTTLs().catch(err => {
        log.error({ err: err.message }, 'TTL refresh failed');
      });
    }, intervalMs);
    log.info({ intervalMs }, 'TTL refresh started');
  }

  /**
   * Stop TTL refresh loop
   */
  stopTTLRefresh() {
    if (this._ttlInterval) {
      clearInterval(this._ttlInterval);
      this._ttlInterval = null;
      log.info('TTL refresh stopped');
    }
  }

  /**
   * Clean up on shutdown
   */
  async shutdown() {
    this.stopTTLRefresh();

    // Remove all local viewers from Redis
    for (const [arn, viewerIds] of this.localViewers.entries()) {
      for (const viewerId of viewerIds) {
        await this.removeViewer(arn, viewerId);
      }
    }

    this.localViewers.clear();
    log.info('shutdown complete');
  }
}

module.exports = ViewerTracker;
