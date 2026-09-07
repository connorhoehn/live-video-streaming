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
/**
 * One sorted set per channel: member = viewerId, score = last heartbeat.
 *
 * This used to be an INCR counter plus one `viewer:<arn>:<id>` key per viewer,
 * each with its own TTL — and the two could not stay in agreement. A viewer
 * key expiring never decremented the counter, so the count only ever drifted
 * upward, and `addViewer` incremented unconditionally, so any client that
 * announces itself more than once (an HLS player polls its playlist every few
 * seconds — the natural heartbeat) counted as a new viewer on every poll.
 *
 * A sorted set makes presence idempotent: re-announcing updates a score
 * instead of adding a body, expiry is a range delete, and the count is a
 * ZCARD of what remains. There is nothing to drift from.
 *
 * A new key prefix, deliberately: `viewers:<arn>` may still hold a string
 * from the old shape, and ZADD onto that is a WRONGTYPE error.
 */
const VIEWERS_PREFIX = 'viewers:z:';
const viewersKey = (arn) => `${VIEWERS_PREFIX}${arn}`;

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
    if (typeof r.zAdd === 'function') return r;      // already a raw client
    if (r.client && typeof r.client.zAdd === 'function') return r.client;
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
      // Only connection-backed viewers go in the local cache, and only they
      // are re-asserted by the refresh loop — because only for them does this
      // node genuinely KNOW the viewer is still there (it is holding the
      // transport). An HLS viewer's presence is the manifest poll itself and
      // nothing else: there is no close event, so `removeViewer` is never
      // called for one. Caching them here would make the refresh loop
      // resurrect everyone who ever watched, on every tick, forever — a count
      // that could only go up.
      if (type !== 'hls') {
        if (!this.localViewers.has(arn)) this.localViewers.set(arn, new Set());
        this.localViewers.get(arn).add(viewerId);
      }

      const key = viewersKey(arn);
      await this._redis.zAdd(key, { score: Date.now(), value: String(viewerId) });
      // The whole set expires if every viewer stops heartbeating — a channel
      // nobody watched in `ttlSeconds` leaves no key behind at all.
      await this._redis.expire(key, this.ttlSeconds);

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
      const viewers = this.localViewers.get(arn);
      if (viewers) {
        viewers.delete(viewerId);
        if (viewers.size === 0) this.localViewers.delete(arn);
      }

      const key = viewersKey(arn);
      await this._redis.zRem(key, String(viewerId));
      if ((await this._redis.zCard(key)) === 0) await this._redis.del(key);

      log.debug({ arn, viewerId }, 'viewer removed');
    } catch (err) {
      log.error({ err: err.message, arn, viewerId }, 'failed to remove viewer');
    }
  }

  /** Drop everyone whose last heartbeat is older than the TTL. */
  async _prune(arn) {
    await this._redis.zRemRangeByScore(viewersKey(arn), 0, Date.now() - this.ttlSeconds * 1000);
  }

  /**
   * Get concurrent viewer count for a channel.
   *
   * `null` and `0` are DIFFERENT CLAIMS and must stay different all the way to
   * the badge: 0 is "counted, nobody is there"; null is "nobody counted". This
   * returned 0 for both, which is the structural-zero failure that already
   * shipped once here — the tracker was handed a RedisMeshState wrapper rather
   * than a client, every call threw, and "N watching" read 0 on every channel
   * while an audience was watching. A confident zero is worse than a blank,
   * because it looks measured.
   *
   * @param {string} arn - Channel ARN
   * @returns {Promise<number|null>} Count, or null when it CANNOT be measured
   */
  async getViewerCount(arn) {
    if (!this._redis) return null;
    try {
      await this._prune(arn);
      return await this._redis.zCard(viewersKey(arn));
    } catch (err) {
      log.error({ err: err.message, arn }, 'failed to get viewer count');
      return null;
    }
  }

  /**
   * Get viewer counts for all channels.
   *
   * SCAN rather than KEYS: KEYS is O(total keyspace) and blocks Redis, which
   * at scale is a sustained pod-killer. Each page's prune+count pair is
   * pipelined, so a page costs one round trip rather than 2N.
   *
   * @returns {Promise<Map<string, number>>} Map of arn -> count
   */
  async getAllViewerCounts() {
    const counts = new Map();
    if (!this._redis) return counts;
    try {
      const iter = this._redis.scanIterator({ MATCH: `${VIEWERS_PREFIX}*`, COUNT: 1000 });
      const cutoff = Date.now() - this.ttlSeconds * 1000;
      let batch = [];
      const flush = async () => {
        if (!batch.length) return;
        const pipe = this._redis.multi();
        for (const key of batch) {
          pipe.zRemRangeByScore(key, 0, cutoff);
          pipe.zCard(key);
        }
        const replies = await pipe.exec();
        for (let i = 0; i < batch.length; i++) {
          // Two replies per key; the count is the second of each pair.
          const card = replies[i * 2 + 1];
          counts.set(batch[i].slice(VIEWERS_PREFIX.length), Number(card) || 0);
        }
        batch = [];
      };
      for await (const key of iter) {
        batch.push(key);
        if (batch.length >= 500) await flush();
      }
      await flush();
    } catch (err) {
      log.error({ err: err.message }, 'failed to get all viewer counts');
    }
    return counts;
  }

  /**
   * Re-assert this node's viewers (called periodically).
   *
   * A viewer's presence IS its last heartbeat, so refreshing is the same
   * write as adding: bump the score, push the key's expiry out. Pipelined
   * into one round trip regardless of how many viewers this node holds.
   */
  async refreshTTLs() {
    if (this.localViewers.size === 0 || !this._redis) return;
    try {
      const now = Date.now();
      const pipe = this._redis.multi();
      for (const [arn, viewerIds] of this.localViewers.entries()) {
        if (viewerIds.size === 0) continue;
        const key = viewersKey(arn);
        for (const viewerId of viewerIds) {
          pipe.zAdd(key, { score: now, value: String(viewerId) });
        }
        pipe.expire(key, this.ttlSeconds);
      }
      await pipe.exec();
    } catch (err) {
      log.error({ err: err.message }, 'failed to refresh viewer heartbeats');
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
