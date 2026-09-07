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

/**
 * The transports an audience can arrive on. A channel can be watched over HLS
 * and over WHEP at the same time, and the two are not interchangeable: HLS
 * presence is inferred from a manifest poll and lags reality by seconds, WHEP
 * presence is a connection this node is holding. Collapsing them into one
 * number is right for "N watching" and wrong for anyone asking whether the
 * realtime path is carrying anybody.
 *
 * `viewers:z:<arn>` stays the union and stays the thing `getViewerCount` and
 * `getAllViewerCounts` read — every existing consumer keeps its meaning. The
 * per-kind sets sit under a DIFFERENT prefix on purpose: `getAllViewerCounts`
 * SCANs `viewers:z:*` and would otherwise report `whep:<arn>` as a channel of
 * its own.
 */
const KINDS = ['whep', 'hls'];
const KIND_PREFIX = 'viewers:k:';
const kindKey = (kind, arn) => `${KIND_PREFIX}${kind}:${arn}`;
const normalizeKind = (type) => (KINDS.includes(type) ? type : 'whep');

class ViewerTracker {
  /**
   * @param {object} config
   * @param {object} config.redis - Redis client
   * @param {object} [config.transportManager] - mediasoup transport manager
   * @param {number} [config.ttlSeconds=300] - TTL for viewer entries (5min default)
   * @param {number} [config.refreshIntervalMs] - heartbeat cadence for
   *   connection-backed viewers. Defaults to a third of the TTL so a viewer
   *   survives two lost ticks.
   */
  constructor(config) {
    this.redis = config.redis;
    this.transportManager = config.transportManager;
    this.ttlSeconds = config.ttlSeconds || 300;
    this.refreshIntervalMs = config.refreshIntervalMs
      || Math.max(5000, Math.min(60000, Math.floor(this.ttlSeconds * 1000 / 3)));

    // Local cache: arn -> Map<viewerId, kind>. The kind is carried so the
    // refresh loop can re-assert a viewer into the SAME per-kind set it was
    // added to; a Map keeps `.has()`/`.size` working for anything that only
    // cares about membership.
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
    const kind = normalizeKind(type);
    try {
      // Only connection-backed viewers go in the local cache, and only they
      // are re-asserted by the refresh loop — because only for them does this
      // node genuinely KNOW the viewer is still there (it is holding the
      // transport). An HLS viewer's presence is the manifest poll itself and
      // nothing else: there is no close event, so `removeViewer` is never
      // called for one. Caching them here would make the refresh loop
      // resurrect everyone who ever watched, on every tick, forever — a count
      // that could only go up.
      if (kind !== 'hls') {
        if (!this.localViewers.has(arn)) this.localViewers.set(arn, new Map());
        this.localViewers.get(arn).set(String(viewerId), kind);
        // Arm the heartbeat the moment there is something to heartbeat FOR.
        //
        // Nothing in app.js ever calls startTTLRefresh, and an HLS viewer did
        // not need it — the manifest poll IS their heartbeat. A WHEP viewer
        // has no poll: they open a transport and go quiet. Without this, a
        // realtime viewer aged out of the count at `ttlSeconds` (60 in this
        // deployment) while still watching, and the badge fell to 0 a minute
        // into every broadcast — the exact structural-zero shape this whole
        // change set exists to stop.
        //
        // Self-arming rather than wired from app.js so the loop cannot be
        // forgotten again, and self-stopping (see refreshTTLs) so a node with
        // no connection-backed viewers holds no timer.
        this._ensureTTLRefresh();
      }

      const key = viewersKey(arn);
      const kKey = kindKey(kind, arn);
      const entry = { score: Date.now(), value: String(viewerId) };
      // One round trip for both sets. The union and the per-kind set are
      // written together so a reader can never see a viewer in one and not
      // the other for longer than the pipeline takes.
      // The whole set expires if every viewer stops heartbeating — a channel
      // nobody watched in `ttlSeconds` leaves no key behind at all.
      await this._redis.multi()
        .zAdd(key, entry)
        .expire(key, this.ttlSeconds)
        .zAdd(kKey, entry)
        .expire(kKey, this.ttlSeconds)
        .exec();

      log.debug({ arn, viewerId, type: kind }, 'viewer added');
    } catch (err) {
      log.error({ err: err.message, arn, viewerId }, 'failed to add viewer');
    }
  }

  /**
   * Remove a viewer
   * @param {string} arn - Channel ARN
   * @param {string} viewerId - Unique viewer ID
   * @param {string} [type] - Viewer type, when the caller knows it. Omitted,
   *   the viewer is withdrawn from every kind — ZREM of an absent member is a
   *   no-op, so guessing wrong costs nothing but a byte on the wire.
   */
  async removeViewer(arn, viewerId, type) {
    if (!this._redis) return;
    try {
      const viewers = this.localViewers.get(arn);
      const cachedKind = viewers && viewers.get(String(viewerId));
      if (viewers) {
        viewers.delete(String(viewerId));
        if (viewers.size === 0) this.localViewers.delete(arn);
      }

      const kinds = KINDS.includes(type)
        ? [type]
        : (cachedKind ? [cachedKind] : KINDS);

      const key = viewersKey(arn);
      const pipe = this._redis.multi();
      pipe.zRem(key, String(viewerId));
      for (const k of kinds) pipe.zRem(kindKey(k, arn), String(viewerId));
      await pipe.exec();

      // Last viewer out leaves nothing behind — including the per-kind sets,
      // which would otherwise outlive the union key and hand a later reader a
      // breakdown for a channel with no audience.
      if ((await this._redis.zCard(key)) === 0) {
        const cleanup = this._redis.multi();
        cleanup.del(key);
        for (const k of KINDS) cleanup.del(kindKey(k, arn));
        await cleanup.exec();
      }

      log.debug({ arn, viewerId }, 'viewer removed');
    } catch (err) {
      log.error({ err: err.message, arn, viewerId }, 'failed to remove viewer');
    }
  }

  /**
   * Drop everyone whose last heartbeat is older than the TTL.
   *
   * The union and the per-kind sets are pruned with the same cutoff in one
   * round trip, so a breakdown can never sum to more than the total.
   */
  async _prune(arn) {
    const cutoff = Date.now() - this.ttlSeconds * 1000;
    const pipe = this._redis.multi();
    pipe.zRemRangeByScore(viewersKey(arn), 0, cutoff);
    for (const k of KINDS) pipe.zRemRangeByScore(kindKey(k, arn), 0, cutoff);
    await pipe.exec();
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
   * Get the audience split by transport.
   *
   * Same honesty rule as `getViewerCount`: `null` means nobody counted, not
   * nobody watching. A channel with a live WHEP audience and no HLS session
   * reports `{ total: 3, whep: 3, hls: 0 }` — the zero there IS measured.
   *
   * `total` is the union, not `whep + hls`: the same viewer could in principle
   * be announced on both, and the union is what "N watching" has always meant.
   *
   * @param {string} arn - Channel ARN
   * @returns {Promise<{total:number, whep:number, hls:number}|null>}
   */
  async getViewerCountsByKind(arn) {
    if (!this._redis) return null;
    try {
      await this._prune(arn);
      const pipe = this._redis.multi();
      pipe.zCard(viewersKey(arn));
      for (const k of KINDS) pipe.zCard(kindKey(k, arn));
      const replies = await pipe.exec();
      const out = { total: Number(replies[0]) || 0 };
      KINDS.forEach((k, i) => { out[k] = Number(replies[i + 1]) || 0; });
      return out;
    } catch (err) {
      log.error({ err: err.message, arn }, 'failed to get viewer counts by kind');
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
    if (this.localViewers.size === 0) {
      // Everyone this node was speaking for has left. Stand the timer down;
      // the next addViewer re-arms it.
      this.stopTTLRefresh();
      return;
    }
    if (!this._redis) return;
    try {
      const now = Date.now();
      const pipe = this._redis.multi();
      for (const [arn, viewers] of this.localViewers.entries()) {
        if (viewers.size === 0) continue;
        const key = viewersKey(arn);
        const touchedKinds = new Set();
        for (const [viewerId, kind] of viewers.entries()) {
          const entry = { score: now, value: String(viewerId) };
          pipe.zAdd(key, entry);
          // Re-assert into the same per-kind set, or the breakdown ages out
          // from under a viewer this node is still holding a transport for.
          pipe.zAdd(kindKey(kind, arn), entry);
          touchedKinds.add(kind);
        }
        pipe.expire(key, this.ttlSeconds);
        for (const kind of touchedKinds) pipe.expire(kindKey(kind, arn), this.ttlSeconds);
      }
      await pipe.exec();
    } catch (err) {
      log.error({ err: err.message }, 'failed to refresh viewer heartbeats');
    }
  }

  /** Arm the refresh loop at the configured cadence if it isn't already. */
  _ensureTTLRefresh() {
    if (this._ttlInterval) return;
    this.startTTLRefresh(this.refreshIntervalMs);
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
    // Bookkeeping must never be the reason a process refuses to exit.
    if (typeof this._ttlInterval.unref === 'function') this._ttlInterval.unref();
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

    // Remove all local viewers from Redis. Snapshot first — removeViewer
    // mutates localViewers as it drains, and deleting an arn's entry mid
    // iteration would skip the next one.
    const snapshot = [...this.localViewers.entries()]
      .map(([arn, viewers]) => [arn, [...viewers.entries()]]);
    for (const [arn, viewers] of snapshot) {
      for (const [viewerId, kind] of viewers) {
        await this.removeViewer(arn, viewerId, kind);
      }
    }

    this.localViewers.clear();
    log.info('shutdown complete');
  }
}

module.exports = ViewerTracker;
