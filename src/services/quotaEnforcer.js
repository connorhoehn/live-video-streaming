// Quota enforcement: concurrent stream and viewer limits per account.
// Uses distributed-core RateLimiter for rate-based checks and Redis counters
// for cross-pod aggregation of concurrent streams and viewers.

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'quota-enforcer' });

const { parseCapEnv } = require('../config/caps');

// Internally 0 means "unlimited" (checkStreamLimit / tryIncrementViewers
// short-circuit it). The env used to be read as `parseInt(v) || DEFAULT`,
// so an explicit MAX_CONCURRENT_STREAMS=0 silently became 50. Now an
// explicit 0 / `unlimited` means no cap; unset keeps the default.
const _quotaEnv = (name, dflt) => {
  const v = parseCapEnv(name, dflt);
  return v === Infinity ? 0 : v;
};

const DEFAULT_QUOTAS = {
  MAX_CONCURRENT_STREAMS: _quotaEnv('MAX_CONCURRENT_STREAMS', 50),
  MAX_VIEWERS_PER_CHANNEL: _quotaEnv('MAX_VIEWERS_PER_CHANNEL', 10000),
  MAX_INGEST_BITRATE: _quotaEnv('MAX_INGEST_BITRATE', 8500) // kbps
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

// Atomic CHECK-AND-INCR with TTL backstop and rollback (hub#1231).
// Replaces the two-step GET-then-INCR admission gate where checkViewerLimit
// resolved a snapshot count on one round-trip and incrementViewers wrote on
// a later one. At limit-1 under cluster scale, every concurrent WHEP would
// pass the GET (snapshot still < limit), all would INCR, and the counter
// would overshoot by the concurrency factor. This Lua collapses the gate to
// a single atomic op: INCR; if it would exceed the limit, DECR and signal
// reject; otherwise apply the TTL backstop and return the new value.
//
// KEYS[1] = counter key
// ARGV[1] = limit (integer, > 0 — caller short-circuits the 0=unlimited case
//           so the script stays pure: it never has to interpret "0 means no
//           cap" semantics).
// ARGV[2] = TTL seconds
// returns: new counter value on admit, or -1 on reject (caller treats this
//          as a sentinel so we don't have to multiplex via a Lua table).
const CHECK_INCR_WITH_TTL_LUA = "local v = redis.call('INCR', KEYS[1])\n"
  + "if v > tonumber(ARGV[1]) then\n"
  + "  redis.call('DECR', KEYS[1])\n"
  + "  return -1\n"
  + "end\n"
  + "redis.call('EXPIRE', KEYS[1], ARGV[2])\n"
  + "return v";

// ── Concurrent streams as publisher slots ───────────────────────────────
//
// A bare counter cannot tell a re-publish of the same publisher from a new
// publisher, so an encoder that reconnects while its old session is still
// live is charged twice — at the limit, that is a 429 until the old session
// times out. Slots fix that: one member per (channel, publisher identity),
// `<arn>|<participantId>`, in a sorted set per account whose score is the
// member's expiry (ms). Charging a slot already held adds nothing (ZADD
// returns 0); the count is the number of live members; release is ZREM, so
// a double release is a no-op. Each member expires unless the process that
// holds it keeps refreshing it, so a pod that dies frees its slots within
// STREAM_SLOT_TTL_MS instead of leaking a unit for the 6 h key TTL.
//
// Ownership: a re-publish supersedes the old session, and the old session's
// release then runs AFTER the new session charged the same slot. Each charge
// records its owner (the session's id) in a hash beside the set; a release
// or refresh that names an owner only acts while it still owns the slot.
//
//   quota:stream-slots:<account>        ZSET  member -> expiry ms
//   quota:stream-slot-owners:<account>  HASH  member -> owner
//
// Callers that pass no slot keep the legacy counter (quota:streams:<account>);
// the limit check counts both.

const STREAM_SLOT_TTL_MS = 90 * 1000;
const STREAM_SLOT_REFRESH_MS = 30 * 1000;

// Expired members are dropped (with their owner fields) before any read or
// write. KEYS[1] = slot set, KEYS[2] = owner hash, ARGV[1] = now (ms).
const SLOT_PRUNE_LUA = "local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])\n"
  + "for _, m in ipairs(expired) do redis.call('HDEL', KEYS[2], m) end\n"
  + "if #expired > 0 then redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1]) end\n";

// ARGV: now, expiry, member, owner, key TTL (s). Returns {added, count}.
const SLOT_ACQUIRE_LUA = SLOT_PRUNE_LUA
  + "local added = redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])\n"
  + "redis.call('HSET', KEYS[2], ARGV[3], ARGV[4])\n"
  + "redis.call('EXPIRE', KEYS[1], ARGV[5])\n"
  + "redis.call('EXPIRE', KEYS[2], ARGV[5])\n"
  + "return {added, redis.call('ZCARD', KEYS[1])}";

// ARGV: now, member, owner ('' = whoever holds it). Returns {removed, count}.
const SLOT_RELEASE_LUA = SLOT_PRUNE_LUA
  + "local cur = redis.call('HGET', KEYS[2], ARGV[2])\n"
  + "local removed = 0\n"
  + "if ARGV[3] == '' or not cur or cur == ARGV[3] then\n"
  + "  removed = redis.call('ZREM', KEYS[1], ARGV[2])\n"
  + "  redis.call('HDEL', KEYS[2], ARGV[2])\n"
  + "end\n"
  + "return {removed, redis.call('ZCARD', KEYS[1])}";

// ARGV: now, member, owner, expiry, key TTL (s). Returns 1 while the owner
// still holds the slot (its expiry pushed out), else 0.
const SLOT_REFRESH_LUA = SLOT_PRUNE_LUA
  + "if redis.call('HGET', KEYS[2], ARGV[2]) ~= ARGV[3] then return 0 end\n"
  + "redis.call('ZADD', KEYS[1], ARGV[4], ARGV[2])\n"
  + "redis.call('EXPIRE', KEYS[1], ARGV[5])\n"
  + "redis.call('EXPIRE', KEYS[2], ARGV[5])\n"
  + "return 1";

// ARGV: now, member ('' = none). Returns {count, held}.
const SLOT_COUNT_LUA = SLOT_PRUNE_LUA
  + "local held = 0\n"
  + "if ARGV[2] ~= '' and redis.call('ZSCORE', KEYS[1], ARGV[2]) then held = 1 end\n"
  + "return {redis.call('ZCARD', KEYS[1]), held}";

// ── Viewers as expiring entries ─────────────────────────────────────────
//
// Same idea as the stream slots: one member per viewer session (its
// transport id) in a sorted set per channel, scored by expiry (ms). The pod
// serving the viewer renews it every STREAM_SLOT_REFRESH_MS, so the viewers
// of a pod that died stop counting within STREAM_SLOT_TTL_MS. Session ids
// are never shared, so there is no owner to track.
//
//   quota:viewer-slots:<arn>  ZSET    viewer -> expiry ms
//   quota:viewers:<arn>       STRING  plain counter: written by servers that
//                                     predate the entries, and by callers
//                                     that pass no viewer
//
// Both are counted, so the limit holds while old and new pods run side by
// side. New pods never re-arm the plain counter's TTL, so what an old pod
// leaked there is gone at most 6 h after the last old pod's last admission
// (or at once with the admin reset).

const VIEWER_SLOTS_PREFIX = 'quota:viewer-slots:';

function viewerSlotKeys(arn) {
  return [`${VIEWER_SLOTS_PREFIX}${arn}`, `quota:viewers:${arn}`];
}

const VIEWER_PRUNE_LUA = "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])\n"
  + "local plain = math.max(0, tonumber(redis.call('GET', KEYS[2]) or '0') or 0)\n";

// ARGV: now, expiry, viewer, limit (0 = none), key TTL (s).
// Returns the new count, or -1 when the limit refuses the viewer.
const VIEWER_ACQUIRE_LUA = VIEWER_PRUNE_LUA
  + "local limit = tonumber(ARGV[4])\n"
  + "if limit > 0 and not redis.call('ZSCORE', KEYS[1], ARGV[3])\n"
  + "  and redis.call('ZCARD', KEYS[1]) + plain >= limit then return -1 end\n"
  + "redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])\n"
  + "redis.call('EXPIRE', KEYS[1], ARGV[5])\n"
  + "return redis.call('ZCARD', KEYS[1]) + plain";

// ARGV: now, viewer. Returns the new count.
const VIEWER_RELEASE_LUA = VIEWER_PRUNE_LUA
  + "redis.call('ZREM', KEYS[1], ARGV[2])\n"
  + "return redis.call('ZCARD', KEYS[1]) + plain";

// ARGV: now. Returns the count.
const VIEWER_COUNT_LUA = VIEWER_PRUNE_LUA
  + "return redis.call('ZCARD', KEYS[1]) + plain";

// ARGV: expiry, key TTL (s), viewers... Adds back entries that are gone: the
// caller only names sessions it is serving, so after an admin reset or a
// Redis restart the count returns to the true one.
const VIEWER_REFRESH_LUA = "for i = 3, #ARGV do redis.call('ZADD', KEYS[1], ARGV[1], ARGV[i]) end\n"
  + "redis.call('EXPIRE', KEYS[1], ARGV[2])\n"
  + "return 1";
const VIEWER_REFRESH_BATCH = 500;

/** The slot member for one publisher identity on one channel. */
function streamSlot(arn, participantId) {
  if (!arn || participantId == null || participantId === '') return null;
  return `${arn}|${participantId}`;
}

function streamSlotKeys(account) {
  return [`quota:stream-slots:${account}`, `quota:stream-slot-owners:${account}`];
}

// SHA1 of the check-and-increment script (the per-admission hot path),
// precomputed at module load. Used by EVALSHA to avoid sending the script
// body on every call; the body is constant, so the hash is too.
const CHECK_INCR_WITH_TTL_LUA_SHA = crypto.createHash('sha1').update(CHECK_INCR_WITH_TTL_LUA).digest('hex');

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
    // Stream slots this process holds: `${account}\n${member}` ->
    // { account, member, owner }. Refreshed every STREAM_SLOT_REFRESH_MS so
    // they outlive their TTL only while this process is alive.
    this._heldSlots = new Map();
    // Viewers this process serves: arn -> Set of viewer ids. Renewed on the
    // same timer.
    this._heldViewers = new Map();
    this._slotRefreshTimer = null;
    this.streamSlotTtlMs = STREAM_SLOT_TTL_MS;
    this.streamSlotRefreshMs = STREAM_SLOT_REFRESH_MS;
  }

  /** Stop refreshing held stream slots and viewers (shutdown; tests). */
  stop() {
    if (this._slotRefreshTimer) { clearInterval(this._slotRefreshTimer); this._slotRefreshTimer = null; }
  }

  _stopRefreshIfIdle() {
    if (this._heldSlots.size === 0 && this._heldViewers.size === 0) this.stop();
  }

  _ensureSlotRefresh() {
    if (this._slotRefreshTimer || (this._heldSlots.size === 0 && this._heldViewers.size === 0)) return;
    this._slotRefreshTimer = setInterval(() => {
      this._refreshHeldSlots().catch(() => {});
      this._refreshHeldViewers().catch(() => {});
    }, this.streamSlotRefreshMs);
    if (typeof this._slotRefreshTimer.unref === 'function') this._slotRefreshTimer.unref();
  }

  /**
   * Push out the expiry of every slot this process holds. A slot whose owner
   * changed (another session took it over) or that already expired is
   * dropped from the local set; its owner re-charges or it stays free.
   */
  async _refreshHeldSlots() {
    if (!this.redis || !this.redis.connected) return;
    const now = Date.now();
    const ttlSec = String(Math.ceil(this.streamSlotTtlMs / 1000) * 2);
    for (const [k, h] of [...this._heldSlots]) {
      try {
        const kept = await this._evalNumber(SLOT_REFRESH_LUA, streamSlotKeys(h.account),
          [String(now), h.member, h.owner, String(now + this.streamSlotTtlMs), ttlSec]);
        if (kept !== 1) this._heldSlots.delete(k);
      } catch (err) {
        log.warn({ err: err.message, account: h.account, slot: h.member }, 'stream slot refresh failed');
      }
    }
    this._stopRefreshIfIdle();
  }

  _holdViewer(arn, viewer) {
    let held = this._heldViewers.get(arn);
    if (!held) { held = new Set(); this._heldViewers.set(arn, held); }
    held.add(viewer);
    this._ensureSlotRefresh();
  }

  _dropViewer(arn, viewer) {
    const held = this._heldViewers.get(arn);
    if (!held) return;
    held.delete(viewer);
    if (held.size === 0) this._heldViewers.delete(arn);
    this._stopRefreshIfIdle();
  }

  /** Push out the expiry of every viewer this process serves. */
  async _refreshHeldViewers() {
    if (!this.redis || !this.redis.connected) return;
    const ttlSec = String(Math.ceil(this.streamSlotTtlMs / 1000) * 2);
    for (const arn of [...this._heldViewers.keys()]) {
      const viewers = [...(this._heldViewers.get(arn) || [])];
      for (let i = 0; i < viewers.length; i += VIEWER_REFRESH_BATCH) {
        // Re-checked right before each send: a viewer released meanwhile must
        // not be added back after its ZREM.
        const batch = viewers.slice(i, i + VIEWER_REFRESH_BATCH)
          .filter((v) => this._heldViewers.get(arn)?.has(v));
        if (batch.length === 0) continue;
        try {
          await this._evalNumber(VIEWER_REFRESH_LUA, [viewerSlotKeys(arn)[0]],
            [String(Date.now() + this.streamSlotTtlMs), ttlSec, ...batch]);
        } catch (err) {
          log.warn({ err: err.message, arn }, 'viewer refresh failed');
        }
      }
    }
  }

  /** Viewers counted on a channel now (entries plus the plain counter). @private */
  async _countViewers(arn) {
    return this._evalNumber(VIEWER_COUNT_LUA, viewerSlotKeys(arn), [String(Date.now())]);
  }

  /** Run a Lua script and return its array reply as numbers. @private */
  async _evalNumbers(script, keys, args) {
    const client = this.redis.client;
    if (typeof client.eval !== 'function') throw new Error('redis client does not support eval');
    let reply;
    try {
      reply = await client.eval(script, { keys, arguments: args });
    } catch (_) {
      // ioredis: client.eval(script, numkeys, key1, ..., arg1, ...)
      reply = await client.eval(script, keys.length, ...keys, ...args);
    }
    if (!Array.isArray(reply)) throw new Error('unexpected script reply');
    return reply.map((v) => {
      const n = typeof v === 'number' ? v : parseInt(v, 10);
      return Number.isFinite(n) ? n : 0;
    });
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
    } catch {
      // ioredis: client.eval(script, numkeys, key1, ..., arg1, ...)
      reply = await client.eval(script, keys.length, ...keys, ...args);
    }
    const n = typeof reply === 'number' ? reply : parseInt(reply, 10);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * Run a Lua script via EVALSHA (preferred — server stores only the hash
   * after first send) and fall back to EVAL on NOSCRIPT. The Redis server's
   * script cache is process-scoped; on failover or restart the cache resets,
   * which is what NOSCRIPT signals. EVAL loads the script into the cache as
   * a side-effect so subsequent EVALSHA calls succeed.
   *
   * Coerces the reply to a Number. Used by the hot path
   * (tryIncrementViewers) so we don't ship the 200-byte Lua body on every
   * admission. Falls back transparently for redis clients that don't expose
   * evalSha — same shim ladder as _evalNumber.
   * @private
   */
  async _evalShaNumber(sha, script, keys, args) {
    const client = this.redis.client;
    if (typeof client.eval !== 'function' && typeof client.evalSha !== 'function' && typeof client.evalsha !== 'function') {
      throw new Error('redis client does not support eval/evalSha');
    }

    const isNoScript = (err) => {
      if (!err) return false;
      const msg = (err.message || err.code || '').toString();
      return msg.includes('NOSCRIPT');
    };

    // First try EVALSHA (node-redis v5 → evalSha; ioredis → evalsha).
    try {
      if (typeof client.evalSha === 'function') {
        const reply = await client.evalSha(sha, { keys, arguments: args });
        const n = typeof reply === 'number' ? reply : parseInt(reply, 10);
        return Number.isFinite(n) ? n : 0;
      }
      if (typeof client.evalsha === 'function') {
        const reply = await client.evalsha(sha, keys.length, ...keys, ...args);
        const n = typeof reply === 'number' ? reply : parseInt(reply, 10);
        return Number.isFinite(n) ? n : 0;
      }
    } catch (err) {
      if (!isNoScript(err)) throw err;
      // fall through to EVAL — Redis script cache flushed (failover / SCRIPT FLUSH).
    }

    // EVAL loads the script body into Redis's script cache as a side-effect,
    // so the *next* call's EVALSHA will hit. Same shim ladder as _evalNumber.
    return this._evalNumber(script, keys, args);
  }

  /**
   * Live stream slots of an account, and whether `slot` is one of them.
   * A failure counts no slots (logged): the legacy counter still applies,
   * and the caller's fail-open policy covers Redis being away.
   * @private
   */
  async _countStreamSlots(account, slot) {
    try {
      const [count, held] = await this._evalNumbers(SLOT_COUNT_LUA, streamSlotKeys(account),
        [String(Date.now()), slot || '']);
      return { count, held: held === 1 };
    } catch (err) {
      log.warn({ err: err.message, account }, 'stream slot count failed — counting the legacy counter only');
      return { count: 0, held: false };
    }
  }

  /**
   * Check if concurrent stream limit would be exceeded
   * @param {string} account - Account identifier (default 'default')
   * @param {object} [opts]
   * @param {string} [opts.slot] - The publisher slot (streamSlot(arn, participantId))
   *   this publish will charge. A slot the account already holds is a
   *   re-publish of the same publisher and is always allowed: it adds no unit.
   * @param {number} [opts.supersedes] - Live sessions this publish will close
   *   (a reconnecting publisher's previous session). They are not counted
   *   against the limit. Pass only sessions charged through the legacy
   *   counter; slot-charged ones are covered by `slot`.
   * @returns {Promise<{allowed: boolean, current: number, limit: number}>}
   */
  async checkConcurrentStreams(account = 'default', { slot = null, supersedes = 0 } = {}) {
    try {
      const limit = await this.resolveQuota(account, 'MAX_CONCURRENT_STREAMS');
      if (limit === 0) return { allowed: true, current: 0, limit: 0 }; // unlimited

      if (!this.redis || !this.redis.connected) {
        log.warn('Redis not available, allowing stream (no quota enforcement)');
        return { allowed: true, current: 0, limit };
      }

      const key = `quota:streams:${account}`;
      const current = await this.redis.client.get(key);
      const slots = await this._countStreamSlots(account, slot);
      const count = (parseInt(current, 10) || 0) + slots.count;

      if (slots.held) {
        log.info({ account, slot, current: count, limit }, 'stream quota: re-publish of a held slot');
        return { allowed: true, current: count, limit };
      }
      const replaced = Math.min(Math.max(0, Math.floor(Number(supersedes) || 0)), count);
      if (count - replaced >= limit) {
        log.info({ account, current: count, supersedes: replaced, limit }, 'concurrent stream limit exceeded');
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
   *
   * With `slot`, charges that publisher slot instead (see the slot notes at
   * the top of this file): charging a slot the account already holds adds
   * nothing, and `owner` (the session's id) becomes its holder, so the
   * superseded session's later release leaves it alone. Returns the
   * account's live slot count. The slot is refreshed while this process
   * holds it and expires STREAM_SLOT_TTL_MS after it stops.
   * @param {string} account - Account identifier
   * @param {object} [opts]
   * @param {string} [opts.slot] - streamSlot(arn, participantId)
   * @param {string} [opts.owner] - the charging session's id (required with slot)
   * @returns {Promise<number>} New count
   */
  async incrementStreams(account = 'default', { slot = null, owner = null } = {}) {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      if (slot) {
        if (!owner) throw new Error('incrementStreams: a slot charge needs an owner');
        const now = Date.now();
        const [added, count] = await this._evalNumbers(SLOT_ACQUIRE_LUA, streamSlotKeys(account), [
          String(now), String(now + this.streamSlotTtlMs), slot, String(owner),
          String(Math.ceil(this.streamSlotTtlMs / 1000) * 2),
        ]);
        this._heldSlots.set(`${account}\n${slot}`, { account, member: slot, owner: String(owner) });
        this._ensureSlotRefresh();
        log.debug({ account, slot, added, count }, 'stream slot charged');
        return count;
      }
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
   *
   * With `slot`, releases that publisher slot: only while `owner` still
   * holds it (any holder when owner is omitted), and a second release is a
   * no-op. Returns the account's live slot count.
   * @param {string} account - Account identifier
   * @param {object} [opts]
   * @param {string} [opts.slot] - streamSlot(arn, participantId)
   * @param {string} [opts.owner] - the releasing session's id
   * @returns {Promise<number>} New count
   */
  async decrementStreams(account = 'default', { slot = null, owner = null } = {}) {
    try {
      if (!this.redis || !this.redis.connected) return 0;
      if (slot) {
        const local = this._heldSlots.get(`${account}\n${slot}`);
        if (local && (!owner || local.owner === String(owner))) this._heldSlots.delete(`${account}\n${slot}`);
        this._stopRefreshIfIdle();
        const [removed, count] = await this._evalNumbers(SLOT_RELEASE_LUA, streamSlotKeys(account),
          [String(Date.now()), slot, owner ? String(owner) : '']);
        log.debug({ account, slot, removed, count }, 'stream slot released');
        return count;
      }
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

      const count = await this._countViewers(arn);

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
   * Atomic CHECK-AND-INCR for the per-channel viewer counter (hub#1231).
   *
   * Collapses the two-step admission gate (separate checkViewerLimit GET
   * followed by incrementViewers INCR) into a single Lua round-trip so
   * concurrent WHEPs cannot over-admit. At limit-1 with N concurrent
   * requests across the cluster, the old GET-then-INCR pattern let every
   * request pass the snapshot check and then INCR — counter overshoots
   * by N. This call admits at most `limit - currentCount` of those, and
   * rolls back the surplus INCRs inside the Lua script.
   *
   * Callers MUST short-circuit limit === 0 (unlimited) before invoking
   * this method — the script body assumes the limit is meaningful (>0)
   * so it stays free of conditional logic.
   *
   * Returns:
   *   - { admitted: true, current, limit } — INCR applied + TTL refreshed
   *   - { admitted: false, current: limit, limit } — INCR rolled back inside
   *     the script, counter unchanged from caller's perspective. The cleanup
   *     hook in WHEP relies on this: if admitted is false, _viewerIncremented
   *     stays false and no decrement is issued on session teardown.
   *   - { admitted: true, current: 0, limit: 0, error } — fail-open on Redis
   *     disconnect or script error, matching the existing incrementViewers
   *     fail-open semantics so we don't reject legitimate sessions during a
   *     transient Redis blip.
   *
   * With `viewer` (the session's transport id) the viewer is an expiring
   * entry this process renews until decrementViewers (see the viewer notes at
   * the top of this file); on a fail-open it is still renewed, so it counts
   * once Redis is back. Without it, the plain counter is used.
   *
   * @param {string} arn - Channel ARN
   * @param {number} limit - Resolved viewer cap (must be > 0; caller short-circuits 0=unlimited)
   * @param {object} [opts]
   * @param {string} [opts.viewer] - viewer session id
   * @returns {Promise<{admitted: boolean, current: number, limit: number, error?: string}>}
   */
  async tryIncrementViewers(arn, limit, { viewer = null } = {}) {
    if (viewer) return this._tryAddViewer(arn, limit, viewer);
    if (!this.redis || !this.redis.connected) {
      // Fail-open: matches incrementViewers behavior so a Redis blip doesn't
      // 429-storm legitimate viewers. The pod-local audit metric will still
      // fire from the caller, so operators can correlate fail-open windows
      // with actual Redis incidents.
      return { admitted: true, current: 0, limit, error: 'redis-unavailable' };
    }
    if (!Number.isFinite(limit) || limit <= 0) {
      // Caller violated the contract — limit must be > 0 here. Defend by
      // returning admitted=true (unlimited semantics) so we don't 429 over a
      // wiring bug, but log it so it shows up in incident review.
      log.warn({ arn, limit }, 'tryIncrementViewers called with non-positive limit — treating as unlimited');
      return { admitted: true, current: 0, limit: 0 };
    }
    try {
      const key = `quota:viewers:${arn}`;
      const result = await this._evalShaNumber(
        CHECK_INCR_WITH_TTL_LUA_SHA,
        CHECK_INCR_WITH_TTL_LUA,
        [key],
        [String(limit), String(QUOTA_KEY_TTL_SEC)]
      );
      if (result === -1) {
        log.info({ arn, limit }, 'viewer admission rejected — at cap');
        return { admitted: false, current: limit, limit };
      }
      log.debug({ arn, current: result, limit }, 'viewer admission granted');
      return { admitted: true, current: result, limit };
    } catch (err) {
      // Fail-open on script error so we don't 429-storm during a Redis
      // incident. The cleanup hook stays consistent: _viewerIncremented
      // remains false, so no spurious decrement on teardown.
      log.error({ err: err.message, arn, limit }, 'tryIncrementViewers failed — failing open');
      return { admitted: true, current: 0, limit, error: err.message };
    }
  }

  /** tryIncrementViewers for a named viewer. Same results. @private */
  async _tryAddViewer(arn, limit, viewer) {
    const cap = Number.isFinite(limit) && limit > 0 ? limit : 0;
    let current = 0;
    let error;
    if (!this.redis || !this.redis.connected) {
      error = 'redis-unavailable';
    } else {
      try {
        const now = Date.now();
        current = await this._evalNumber(VIEWER_ACQUIRE_LUA, viewerSlotKeys(arn), [
          String(now), String(now + this.streamSlotTtlMs), viewer, String(cap),
          String(Math.ceil(this.streamSlotTtlMs / 1000) * 2),
        ]);
        if (current === -1) {
          log.info({ arn, limit: cap }, 'viewer admission rejected — at cap');
          return { admitted: false, current: cap, limit: cap };
        }
      } catch (err) {
        log.error({ err: err.message, arn, limit: cap }, 'viewer admission failed — failing open');
        error = err.message;
      }
    }
    this._holdViewer(arn, viewer);
    return { admitted: true, current, limit: cap, ...(error ? { error } : {}) };
  }

  /**
   * Increment viewer counter for a channel
   * @param {string} arn - Channel ARN
   * @param {object} [opts]
   * @param {string} [opts.viewer] - viewer session id (see tryIncrementViewers)
   * @returns {Promise<number>} New count
   */
  async incrementViewers(arn, { viewer = null } = {}) {
    if (viewer) return (await this._tryAddViewer(arn, 0, viewer)).current;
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
   * Decrement viewer counter for a channel. With `viewer`, removes that
   * viewer's entry; doing so twice, or for one never added, changes nothing.
   * @param {string} arn - Channel ARN
   * @param {object} [opts]
   * @param {string} [opts.viewer] - viewer session id
   * @returns {Promise<number>} New count
   */
  async decrementViewers(arn, { viewer = null } = {}) {
    if (viewer) this._dropViewer(arn, viewer);
    try {
      if (!this.redis || !this.redis.connected) return 0;
      if (viewer) {
        return await this._evalNumber(VIEWER_RELEASE_LUA, viewerSlotKeys(arn), [String(Date.now()), viewer]);
      }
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
      const viewers = {};
      for (const prefix of ['quota:viewers:', VIEWER_SLOTS_PREFIX]) {
        for (const key of await this.redis.client.keys(`${prefix}*`)) {
          const arn = key.slice(prefix.length);
          if (viewers[arn] === undefined) viewers[arn] = await this._countViewers(arn);
        }
      }

      // Use the async resolveQuota path so per-account overrides set via
      // the persistent AccountLimitsService (Block 23) show up in admin
      // dashboards — otherwise getUsage reports the env default for any
      // account that has a Redis-hash override.
      const [streamLimit, viewerLimit] = await Promise.all([
        this.resolveQuota(account, 'MAX_CONCURRENT_STREAMS'),
        this.resolveQuota(account, 'MAX_VIEWERS_PER_CHANNEL'),
      ]);
      const slots = await this._countStreamSlots(account, null);
      return {
        account,
        streams: {
          current: (parseInt(streamCount, 10) || 0) + slots.count,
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
module.exports.streamSlot = streamSlot;
module.exports.STREAM_SLOT_TTL_MS = STREAM_SLOT_TTL_MS;
// The Lua bodies, for test doubles of Redis that run them as plain JS.
module.exports._scripts = {
  INCR_WITH_TTL_LUA, DECR_WITH_FLOOR_LUA, CHECK_INCR_WITH_TTL_LUA,
  SLOT_ACQUIRE_LUA, SLOT_RELEASE_LUA, SLOT_REFRESH_LUA, SLOT_COUNT_LUA,
  VIEWER_ACQUIRE_LUA, VIEWER_RELEASE_LUA, VIEWER_COUNT_LUA, VIEWER_REFRESH_LUA,
};
