// RedisLeaseStore — implements distributed-core's LeaseStore interface
// against a node-redis v4 client. Powers SingletonManager via LeasedKVLock.
//
// Wire shape per dcore (see distributed-core/dist/cluster/locks/LeasedKVLock.d.ts):
//   tryClaim(key, { owner, expiresAt }) → true on claim, false on contention
//   renewIfOwner(key, owner, newExpiresAt) → throws if lost
//   releaseIfOwner(key, owner) → silent on not-owned / not-found
//
// All three operations are conditional on the current row's `owner` so two
// processes contending on the same key converge to exactly one leader at
// any moment. Implementation uses one Lua script per atomic op — node-redis
// pipelines this in a single network round-trip.
//
// Why Lua and not WATCH/MULTI: the renew/release ops both need a
// read-then-conditional-write that's atomic w.r.t. another claimant
// stomping in between. Lua scripts run atomically on Redis (single-threaded
// command loop); WATCH/MULTI retry semantics would still race.

'use strict';

// Atomic SET only if key absent OR existing JSON's expiresAt < now.
// Returns 1 on claim, 0 on contention.
const LUA_TRY_CLAIM = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local nextValue = ARGV[2]
local nextTtlMs = tonumber(ARGV[3])

local cur = redis.call('GET', key)
if cur then
  local ok, decoded = pcall(cjson.decode, cur)
  if ok and decoded and tonumber(decoded.expiresAt) and tonumber(decoded.expiresAt) > now then
    return 0
  end
end
redis.call('SET', key, nextValue, 'PX', nextTtlMs)
return 1
`;

// Atomic refresh: only if the row's `owner` field matches.
// Returns 1 on success, 0 on owner mismatch / missing.
const LUA_RENEW_IF_OWNER = `
local key = KEYS[1]
local expectedOwner = ARGV[1]
local nextValue = ARGV[2]
local nextTtlMs = tonumber(ARGV[3])

local cur = redis.call('GET', key)
if not cur then return 0 end
local ok, decoded = pcall(cjson.decode, cur)
if not ok or not decoded or decoded.owner ~= expectedOwner then return 0 end
redis.call('SET', key, nextValue, 'PX', nextTtlMs)
return 1
`;

// Atomic release: only if the row's `owner` matches. Silent on miss.
const LUA_RELEASE_IF_OWNER = `
local key = KEYS[1]
local expectedOwner = ARGV[1]

local cur = redis.call('GET', key)
if not cur then return 0 end
local ok, decoded = pcall(cjson.decode, cur)
if ok and decoded and decoded.owner == expectedOwner then
  redis.call('DEL', key)
  return 1
end
return 0
`;

class RedisLeaseStore {
  /**
   * @param {object} opts
   * @param {object} opts.client            node-redis v4 client (must be connected;
   *                                        we don't manage its lifecycle).
   * @param {string} [opts.keyPrefix='singleton:'] Namespace for lock keys.
   * @param {() => number} [opts.now=Date.now] Inject for tests.
   */
  constructor({ client, keyPrefix = 'singleton:', now = Date.now } = {}) {
    if (!client) throw new Error('RedisLeaseStore: client is required');
    this._client = client;
    this._prefix = keyPrefix;
    this._now = now;
  }

  _key(rawKey) {
    if (typeof rawKey !== 'string' || !rawKey) throw new Error('RedisLeaseStore: key must be a non-empty string');
    return `${this._prefix}${rawKey}`;
  }

  async tryClaim(key, { owner, expiresAt }) {
    if (!owner || typeof expiresAt !== 'number') {
      throw new Error('RedisLeaseStore.tryClaim: owner + expiresAt required');
    }
    const now = this._now();
    const ttlMs = Math.max(1, expiresAt - now);
    const value = JSON.stringify({ owner, expiresAt });
    const result = await this._client.eval(LUA_TRY_CLAIM, {
      keys: [this._key(key)],
      arguments: [String(now), value, String(ttlMs)],
    });
    return Number(result) === 1;
  }

  async renewIfOwner(key, owner, newExpiresAt) {
    if (!owner || typeof newExpiresAt !== 'number') {
      throw new Error('RedisLeaseStore.renewIfOwner: owner + newExpiresAt required');
    }
    const now = this._now();
    const ttlMs = Math.max(1, newExpiresAt - now);
    const value = JSON.stringify({ owner, expiresAt: newExpiresAt });
    const result = await this._client.eval(LUA_RENEW_IF_OWNER, {
      keys: [this._key(key)],
      arguments: [owner, value, String(ttlMs)],
    });
    if (Number(result) !== 1) {
      const err = new Error('lease lost');
      err.code = 'LEASE_LOST';
      throw err;
    }
  }

  async releaseIfOwner(key, owner) {
    if (!owner) return;
    try {
      await this._client.eval(LUA_RELEASE_IF_OWNER, {
        keys: [this._key(key)],
        arguments: [owner],
      });
    } catch (_) {
      // releaseIfOwner is best-effort per the LeaseStore contract.
    }
  }

  /**
   * Read the current lease value without acquiring or modifying it.
   *
   * Added for ADR-003 Phase 2 room-affinity placement — the strategy
   * needs to know which pod currently owns the room (channel arn)
   * without racing for it. Returns null when the key doesn't exist
   * or its value can't be parsed; returns { owner, expiresAt } when
   * present.
   *
   * Does NOT validate expiry against current time — the caller can
   * decide whether to treat an expired-but-unswept value as stale or
   * still authoritative.
   */
  async read(key) {
    const raw = await this._client.get(this._key(key));
    if (raw == null) return null;
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!parsed || typeof parsed !== 'object') return null;
      return { owner: parsed.owner, expiresAt: Number(parsed.expiresAt) || 0 };
    } catch (_) {
      return null;
    }
  }
}

module.exports = RedisLeaseStore;
module.exports.RedisLeaseStore = RedisLeaseStore;
// @private — Lua scripts are internal implementation details; no external
// callers verified. Tests drive via the public tryСlaim/renew/release API.
