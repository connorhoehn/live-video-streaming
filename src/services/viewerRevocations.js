'use strict';

/**
 * Viewer-session revocation (AWS IVS RevokeViewerSession).
 *
 * A playback token names its viewer: `viewerId` (falling back to the older
 * `viewerSession` claim, which the mint route has always set) and
 * `viewerSessionVersion` (an integer, 0 when absent). Revoking
 * (channel, viewerId, versionsLessThanOrEqualTo = N) refuses every playback
 * token for that viewer on that channel whose version is <= N, and closes
 * the viewer's open WHEP transports on every pod. To let the viewer back in,
 * mint a token with a higher version — exactly the IVS contract.
 *
 * Schema (Redis):
 *   viewer-revocation:{<arn>}:<viewerId>   STRING  highest revoked version
 *                                          TTL     the playback-token max TTL
 *   pubsub topic "viewer-revocation"       revoke events, cluster-wide
 *
 * The TTL bound: a token can live at most LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS
 * (default 24 h) after it is minted, so once that long has passed since the
 * revocation every token it was aimed at has expired on its own. A second
 * revoke keeps the higher version and restarts the clock.
 *
 * Reads: WHEP admission asks Redis (one GET, next to a transport setup that
 * costs far more). HLS manifest and segment requests are the hot path, so
 * they check an in-memory copy instead, kept current by the revoke events
 * (immediate) and by a resync that rescans the keys every few seconds
 * (LVS_VIEWER_REVOCATION_SYNC_MS, default 5000) so a missed event or a pod
 * that started after the revoke converges. Both fail open on a Redis error,
 * as the participant denylist does.
 */

const log = require('../log').child({ subsystem: 'viewer-revocation' });

const PUBSUB_TOPIC = 'viewer-revocation';
const KEY_PREFIX = 'viewer-revocation:';
const DEFAULT_SYNC_MS = 5000;
const MAX_VIEWER_ID_LENGTH = 128;
const MAX_VERSION = Number.MAX_SAFE_INTEGER;

const revocationKey = (arn, viewerId) => `${KEY_PREFIX}{${arn}}:${viewerId}`;

function parseKey(key) {
  if (typeof key !== 'string' || !key.startsWith(`${KEY_PREFIX}{`)) return null;
  const rest = key.slice(KEY_PREFIX.length + 1);
  const end = rest.indexOf('}:');
  if (end <= 0) return null;
  return { arn: rest.slice(0, end), viewerId: rest.slice(end + 2) };
}

// Keep the higher version, restart the TTL either way. Returns the stored version.
const REVOKE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '-1') or -1
local n = tonumber(ARGV[1])
if n > cur then cur = n end
redis.call('SET', KEYS[1], tostring(cur), 'EX', tonumber(ARGV[2]))
return tostring(cur)
`;

/** The playback token's viewer, or null when the token names none. */
function playbackViewerOf(claims) {
  if (!claims || typeof claims !== 'object') return null;
  const id = typeof claims.viewerId === 'string' && claims.viewerId
    ? claims.viewerId
    : (typeof claims.viewerSession === 'string' && claims.viewerSession ? claims.viewerSession : null);
  if (!id) return null;
  const v = claims.viewerSessionVersion;
  return {
    viewerId: id,
    viewerSession: typeof claims.viewerSession === 'string' ? claims.viewerSession : null,
    viewerSessionVersion: Number.isSafeInteger(v) && v >= 0 ? v : 0,
  };
}

/** Validate a viewer id (the mint route and the revoke route share this). */
function viewerIdError(v) {
  if (typeof v !== 'string' || !v.trim()) return 'viewerId must be a non-empty string';
  if (v.length > MAX_VIEWER_ID_LENGTH) return `viewerId must be at most ${MAX_VIEWER_ID_LENGTH} characters`;
  return null;
}

/** Validate a viewer-session version: a non-negative safe integer. */
function versionError(v, name = 'viewerSessionVersion') {
  if (!Number.isSafeInteger(v) || v < 0) return `${name} must be a non-negative integer`;
  return null;
}

class ViewerRevocations {
  /**
   * @param {object} opts
   * @param {object} opts.redis  RedisMeshState (with `.client`) or a raw node-redis client
   * @param {object} [opts.clusterAdapter]  exposes `.pubsub.publish/subscribe`
   * @param {string} [opts.nodeId]
   * @param {() => number} opts.ttlSeconds  current playback-token max TTL
   * @param {number} [opts.syncIntervalMs]
   * @param {() => number} [opts.now]
   */
  constructor({ redis, clusterAdapter, nodeId, ttlSeconds, syncIntervalMs, now = Date.now } = {}) {
    this.redis = redis || null;
    this.clusterAdapter = clusterAdapter || null;
    this.nodeId = nodeId || null;
    this._ttlSeconds = typeof ttlSeconds === 'function' ? ttlSeconds : () => Number(ttlSeconds) || 86400;
    const envSync = parseInt(process.env.LVS_VIEWER_REVOCATION_SYNC_MS, 10);
    this.syncIntervalMs = syncIntervalMs || (Number.isFinite(envSync) && envSync > 0 ? envSync : DEFAULT_SYNC_MS);
    this._now = now;
    this._cache = new Map();  // `${arn}\0${viewerId}` -> { maxVersion, expiresAt }
    this._handlers = new Set();
    this._clusterSubId = null;
    this._timer = null;
  }

  get _client() {
    const r = this.redis;
    if (!r) return null;
    if (typeof r.get === 'function' && typeof r.eval === 'function') return r;
    if (r.connected === false) return null;
    if (r.client && typeof r.client.get === 'function') return r.client;
    return null;
  }

  setClusterAdapter(clusterAdapter) {
    this.clusterAdapter = clusterAdapter || null;
    if (this._handlers.size > 0 || this._timer) this._wireCluster();
  }

  _wireCluster() {
    if (this._clusterSubId || !this.clusterAdapter || !this.clusterAdapter.pubsub) return;
    this._clusterSubId = this.clusterAdapter.pubsub.subscribe(PUBSUB_TOPIC, (_topic, payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.sourceNodeId && payload.sourceNodeId === this.nodeId) return;
      this._apply(payload);
    });
  }

  /** Handler gets every revoke, local or from another pod: ({ arn, viewerId, maxVersion }). */
  subscribe(handler) {
    if (typeof handler !== 'function') return () => {};
    this._handlers.add(handler);
    this._wireCluster();
    return () => { this._handlers.delete(handler); };
  }

  _remember(arn, viewerId, maxVersion, ttlMs) {
    const k = `${arn}\0${viewerId}`;
    const prev = this._cache.get(k);
    const expiresAt = this._now() + ttlMs;
    if (prev && prev.maxVersion > maxVersion) maxVersion = prev.maxVersion;
    this._cache.set(k, { maxVersion, expiresAt: prev ? Math.max(prev.expiresAt, expiresAt) : expiresAt });
  }

  _apply(event) {
    const { arn, viewerId } = event;
    const maxVersion = Number(event.maxVersion);
    if (!arn || !viewerId || !Number.isFinite(maxVersion)) return;
    const ttlMs = Number(event.ttlSeconds) > 0 ? Number(event.ttlSeconds) * 1000 : this._ttlSeconds() * 1000;
    this._remember(arn, viewerId, maxVersion, ttlMs);
    for (const h of this._handlers) {
      try { h({ arn, viewerId, maxVersion }); } catch (_) { /* a handler's failure is its own */ }
    }
  }

  /**
   * Revoke `viewerId`'s sessions on `arn` with version <= `versionsLessThanOrEqualTo`.
   * @returns {Promise<{ maxVersion: number, expiresAt: string }|null>} null when Redis is unavailable
   */
  async revoke(arn, viewerId, { versionsLessThanOrEqualTo = 0 } = {}) {
    const c = this._client;
    if (!c) return null;
    const ttl = this._ttlSeconds();
    const stored = await c.eval(REVOKE_LUA, {
      keys: [revocationKey(arn, viewerId)],
      arguments: [String(versionsLessThanOrEqualTo), String(ttl)],
    });
    const maxVersion = Number(stored);
    const event = { arn, viewerId, maxVersion, ttlSeconds: ttl, sourceNodeId: this.nodeId, at: this._now() };
    this._apply(event);
    if (this.clusterAdapter && this.clusterAdapter.pubsub) {
      try {
        const p = this.clusterAdapter.pubsub.publish(PUBSUB_TOPIC, event);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* the resync covers a failed publish */ }
    }
    log.info({ arn, viewerId, maxVersion }, 'viewer session revoked');
    return { maxVersion, expiresAt: new Date(this._now() + ttl * 1000).toISOString() };
  }

  /** Memory-only check (hot path). True when the token's session is revoked. */
  isRevokedCached(arn, viewer) {
    if (!viewer || !viewer.viewerId) return false;
    const k = `${arn}\0${viewer.viewerId}`;
    const e = this._cache.get(k);
    if (!e) return false;
    if (e.expiresAt <= this._now()) { this._cache.delete(k); return false; }
    return viewer.viewerSessionVersion <= e.maxVersion;
  }

  /** Authoritative check against Redis, falling back to memory on an error. */
  async isRevoked(arn, viewer) {
    if (!viewer || !viewer.viewerId) return false;
    const c = this._client;
    if (!c) return this.isRevokedCached(arn, viewer);
    try {
      const raw = await c.get(revocationKey(arn, viewer.viewerId));
      if (raw === null || raw === undefined) return this.isRevokedCached(arn, viewer);
      const maxVersion = Number(raw);
      if (!Number.isFinite(maxVersion)) return false;
      return viewer.viewerSessionVersion <= maxVersion;
    } catch (err) {
      log.warn({ err: err.message, arn }, 'viewer revocation read failed (memory fallback)');
      return this.isRevokedCached(arn, viewer);
    }
  }

  /** Rebuild the memory copy from Redis (every key, with its remaining TTL). */
  async sync() {
    const c = this._client;
    if (!c) return false;
    const found = [];
    for await (const page of c.scanIterator({ MATCH: `${KEY_PREFIX}*`, COUNT: 500 })) {
      for (const key of Array.isArray(page) ? page : [page]) found.push(key);
    }
    const fresh = new Map();
    for (let i = 0; i < found.length; i += 500) {
      const batch = found.slice(i, i + 500);
      const m = c.multi();
      for (const key of batch) { m.get(key); m.pTTL(key); }
      const replies = await m.exec();
      batch.forEach((key, j) => {
        const parsed = parseKey(key);
        const maxVersion = Number(replies[j * 2]);
        const pttl = Number(replies[j * 2 + 1]);
        if (!parsed || !Number.isFinite(maxVersion) || !(pttl > 0)) return;
        const k = `${parsed.arn}\0${parsed.viewerId}`;
        fresh.set(k, { maxVersion, expiresAt: this._now() + pttl });
        const prev = this._cache.get(k);
        if (!prev || prev.maxVersion < maxVersion) {
          for (const h of this._handlers) {
            try { h({ arn: parsed.arn, viewerId: parsed.viewerId, maxVersion }); } catch (_) { /* */ }
          }
        }
      });
    }
    this._cache = fresh;
    return true;
  }

  start() {
    this._wireCluster();
    if (this._timer) return;
    const run = () => this.sync().catch((err) => log.warn({ err: err.message }, 'viewer revocation sync failed'));
    run();
    this._timer = setInterval(run, this.syncIntervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

ViewerRevocations.PUBSUB_TOPIC = PUBSUB_TOPIC;

module.exports = {
  ViewerRevocations,
  playbackViewerOf,
  viewerIdError,
  versionError,
  revocationKey,
  MAX_VIEWER_ID_LENGTH,
  MAX_VERSION,
};
