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
   * Track a new viewer
   * @param {string} arn - Channel ARN
   * @param {string} viewerId - Unique viewer ID (sessionId, consumerId, etc.)
   * @param {string} [type='whep'] - Viewer type: 'whep' or 'hls'
   */
  async addViewer(arn, viewerId, type = 'whep') {
    try {
      // Add to local cache
      if (!this.localViewers.has(arn)) {
        this.localViewers.set(arn, new Set());
      }
      this.localViewers.get(arn).add(viewerId);

      // Increment Redis counter
      const key = `viewers:${arn}`;
      await this.redis.incr(key);
      await this.redis.expire(key, this.ttlSeconds);

      // Track individual viewer with TTL
      const viewerKey = `viewer:${arn}:${viewerId}`;
      await this.redis.setEx(viewerKey, this.ttlSeconds, type);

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
      const exists = await this.redis.get(viewerKey);
      if (exists) {
        await this.redis.del(viewerKey);

        // Decrement Redis counter
        const key = `viewers:${arn}`;
        const count = await this.redis.decr(key);

        // Clean up counter if it reaches 0
        if (count <= 0) {
          await this.redis.del(key);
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
    try {
      const key = `viewers:${arn}`;
      const count = await this.redis.get(key);
      return parseInt(count, 10) || 0;
    } catch (err) {
      log.error({ err: err.message, arn }, 'failed to get viewer count');
      return 0;
    }
  }

  /**
   * Get viewer counts for all channels
   * @returns {Promise<Map<string, number>>} Map of arn -> count
   */
  async getAllViewerCounts() {
    try {
      const keys = await this.redis.keys('viewers:*');
      const counts = new Map();

      for (const key of keys) {
        const arn = key.replace('viewers:', '');
        const count = await this.redis.get(key);
        counts.set(arn, parseInt(count, 10) || 0);
      }

      return counts;
    } catch (err) {
      log.error({ err: err.message }, 'failed to get all viewer counts');
      return new Map();
    }
  }

  /**
   * Refresh TTL for active viewers (called periodically)
   */
  async refreshTTLs() {
    try {
      for (const [arn, viewerIds] of this.localViewers.entries()) {
        for (const viewerId of viewerIds) {
          const viewerKey = `viewer:${arn}:${viewerId}`;
          const exists = await this.redis.get(viewerKey);
          if (exists) {
            await this.redis.expire(viewerKey, this.ttlSeconds);
          } else {
            // Viewer expired in Redis but still in local cache - remove it
            viewerIds.delete(viewerId);
          }
        }

        // Refresh channel counter TTL
        if (viewerIds.size > 0) {
          await this.redis.expire(`viewers:${arn}`, this.ttlSeconds);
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
