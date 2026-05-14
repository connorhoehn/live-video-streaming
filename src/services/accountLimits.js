// Per-account quota override service (Block 23).
//
// Backed by Redis hashes at `quota:account:<accountId>` with fields
//   maxConcurrentStreams   - integer; overrides env MAX_CONCURRENT_STREAMS
//   maxViewersPerChannel   - integer; overrides env MAX_VIEWERS_PER_CHANNEL
//
// The QuotaEnforcer consults this service for every checkConcurrentStreams /
// checkViewerLimit call. A small in-memory cache (default 30 s TTL) keeps
// hot paths off Redis while still letting admin writes propagate within
// the cache window without a restart.
//
// Both `_channelRedis` and `redisMesh` are probed (same pattern used by
// rateLimit.js pickBackend) so this service engages in legacy or dcore mode.

'use strict';

const log = require('../log').child({ subsystem: 'account-limits' });

const KEY_PREFIX = 'quota:account:';

function parseIntOrUndef(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function normalizeLimits(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const limits = {};
  const streams = parseIntOrUndef(raw.maxConcurrentStreams);
  const viewers = parseIntOrUndef(raw.maxViewersPerChannel);
  if (streams !== undefined) limits.maxConcurrentStreams = streams;
  if (viewers !== undefined) limits.maxViewersPerChannel = viewers;
  return Object.keys(limits).length ? limits : null;
}

function pickRedis({ redisMesh, _channelRedis } = {}) {
  // Prefer explicit channel Redis (dcore mode) over the mesh adapter that
  // may not expose a raw client. Mirrors src/middleware/rateLimit.js.
  const sources = [_channelRedis, redisMesh];
  for (const src of sources) {
    if (!src) continue;
    if (src.client && (src.connected === undefined || src.connected)) {
      return src.client;
    }
  }
  return null;
}

class AccountLimitsService {
  /**
   * @param {object} opts
   * @param {object} [opts.redisMesh]      - mesh state (or adapter) — fallback source
   * @param {object} [opts.channelRedis]   - explicit Redis source (preferred)
   * @param {number} [opts.cacheMs=30000]  - in-memory cache TTL
   * @param {object} [opts.client]         - bypass discovery, inject a Redis client directly (tests)
   */
  constructor({ redisMesh = null, channelRedis = null, cacheMs = 30000, client = null } = {}) {
    this.redisMesh = redisMesh;
    this._channelRedis = channelRedis;
    this.cacheMs = cacheMs;
    // Allow tests / custom wiring to inject a client directly.
    this._injectedClient = client;
    // Map<accountId, { value: limits|null, expiresAt: ms }>
    this._cache = new Map();
  }

  _client() {
    if (this._injectedClient) return this._injectedClient;
    return pickRedis({ redisMesh: this.redisMesh, _channelRedis: this._channelRedis });
  }

  _cacheGet(accountId) {
    const entry = this._cache.get(accountId);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this._cache.delete(accountId);
      return undefined;
    }
    return entry.value;
  }

  _cacheSet(accountId, value) {
    this._cache.set(accountId, { value, expiresAt: Date.now() + this.cacheMs });
  }

  _invalidate(accountId) {
    this._cache.delete(accountId);
  }

  /**
   * Fetch overrides for an account.
   * @param {string} accountId
   * @returns {Promise<{maxConcurrentStreams?:number, maxViewersPerChannel?:number}|null>}
   */
  async getLimits(accountId) {
    if (!accountId) return null;
    const cached = this._cacheGet(accountId);
    if (cached !== undefined) return cached;

    const client = this._client();
    if (!client) {
      // No backend → no override; cache the null so we don't probe again.
      this._cacheSet(accountId, null);
      return null;
    }

    let raw;
    try {
      raw = await client.hGetAll(`${KEY_PREFIX}${accountId}`);
    } catch (err) {
      log.warn({ err: err.message, accountId }, 'hGetAll failed; treating as no override');
      return null;
    }
    const limits = normalizeLimits(raw);
    this._cacheSet(accountId, limits);
    return limits;
  }

  /**
   * Write overrides for an account. Either field is optional; absent fields
   * are not touched on the existing hash.
   * @param {string} accountId
   * @param {object} limits
   * @returns {Promise<{maxConcurrentStreams?:number, maxViewersPerChannel?:number}|null>}
   */
  async setLimits(accountId, limits) {
    if (!accountId) throw new Error('accountId required');
    const normalized = normalizeLimits(limits);
    if (!normalized) throw new Error('limits must include at least one of maxConcurrentStreams or maxViewersPerChannel');

    const client = this._client();
    if (!client) throw new Error('no Redis client available for AccountLimitsService');

    // Stringify so node-redis v4 stores numbers as plain field values.
    const payload = {};
    for (const [k, v] of Object.entries(normalized)) payload[k] = String(v);
    await client.hSet(`${KEY_PREFIX}${accountId}`, payload);

    this._invalidate(accountId);
    // Return the merged effective value (re-read so partial updates are accurate).
    return this.getLimits(accountId);
  }

  /**
   * Remove all overrides for an account (falls back to env defaults).
   */
  async deleteLimits(accountId) {
    if (!accountId) throw new Error('accountId required');
    const client = this._client();
    if (!client) throw new Error('no Redis client available for AccountLimitsService');
    await client.del(`${KEY_PREFIX}${accountId}`);
    this._invalidate(accountId);
    return true;
  }

  /**
   * Enumerate configured account IDs.
   * Uses scanIterator when available, otherwise falls back to KEYS.
   */
  async listAccounts() {
    const client = this._client();
    if (!client) return [];

    const pattern = `${KEY_PREFIX}*`;
    const ids = [];

    // Prefer scanIterator (non-blocking) when the client exposes it.
    if (typeof client.scanIterator === 'function') {
      try {
        for await (const key of client.scanIterator({ MATCH: pattern, COUNT: 100 })) {
          if (typeof key === 'string' && key.startsWith(KEY_PREFIX)) {
            ids.push(key.slice(KEY_PREFIX.length));
          }
        }
        return ids;
      } catch (err) {
        log.warn({ err: err.message }, 'scanIterator failed; falling back to KEYS');
      }
    }

    if (typeof client.keys === 'function') {
      try {
        const keys = await client.keys(pattern);
        for (const k of keys) {
          if (k.startsWith(KEY_PREFIX)) ids.push(k.slice(KEY_PREFIX.length));
        }
      } catch (err) {
        log.warn({ err: err.message }, 'KEYS scan failed');
      }
    }
    return ids;
  }

  /**
   * Bulk fetch for admin listing — returns { [accountId]: limits }.
   */
  async getAll() {
    const ids = await this.listAccounts();
    const out = {};
    for (const id of ids) {
      const limits = await this.getLimits(id);
      out[id] = limits || {};
    }
    return out;
  }
}

module.exports = AccountLimitsService;
module.exports.AccountLimitsService = AccountLimitsService;
module.exports._normalizeLimits = normalizeLimits;
module.exports._pickRedis = pickRedis;
module.exports.KEY_PREFIX = KEY_PREFIX;
