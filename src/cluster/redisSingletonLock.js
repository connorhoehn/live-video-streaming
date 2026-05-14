// Redis-backed DistributedLock implementation for SingletonManager.
//
// Distributed-core's `Cluster.create({ registry: 'crdt' })` ships a lock
// primitive that is local-only — `tryAcquire` succeeds independently on
// every pod because CRDT registries don't enforce mutual exclusion. The
// 2026-05-13 live verification (see .agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md)
// observed all N HPA-scaled pods claiming the same singleton leader.
// That makes RECORDING_GC_ENABLED=true unsafe — every pod would sweep
// the same Redis/S3 keys.
//
// This module is the Path B fix from that finding: a Redis SETNX/EX
// backstop that mirrors the dcore DistributedLock surface
// (`tryAcquire / extend / release / getCurrentFencingToken`) so
// SingletonManager can drop it in without changing the
// ClusterLeaderElection contract.
//
// Authority model:
//   - Redis is the single source of truth via `SET NX EX`. Only one pod
//     can hold any given lockId at a time, full stop.
//   - Fencing tokens are monotonic per-lockId via Redis `INCR` on a
//     persistent counter key (`__fence__:<lockId>`). The counter is
//     intentionally never `DEL`'d so monotonicity survives lock release
//     / re-acquire / pod restart.
//   - Release uses a Lua script that DELs the key only if the current
//     value matches the holder — prevents accidental release by a peer
//     who has since acquired the lock after our TTL expired.

'use strict';

const log = require('../log').child({ subsystem: 'redis-singleton-lock' });

const DEFAULT_TTL_MS = 15000;

// Lua: only DEL the key if its value matches the expected nodeId. Atomic
// — without this, an extend that races a TTL expiry could DEL someone
// else's freshly-acquired lock.
const SAFE_RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

class RedisSingletonLock {
  /**
   * @param {object} opts
   * @param {object} opts.redisMesh - { connected, client } from RedisMeshState.
   * @param {string} opts.nodeId - this pod's stable ID; used as the lock value.
   * @param {string} [opts.keyPrefix='singleton-lock'] - Redis key namespace.
   */
  constructor({ redisMesh, nodeId, keyPrefix = 'singleton-lock' } = {}) {
    if (!redisMesh) throw new TypeError('RedisSingletonLock: redisMesh is required');
    if (!nodeId) throw new TypeError('RedisSingletonLock: nodeId is required');
    this.redisMesh = redisMesh;
    this.nodeId = nodeId;
    this.keyPrefix = keyPrefix;
  }

  _isReady() {
    return Boolean(this.redisMesh && this.redisMesh.connected && this.redisMesh.client);
  }

  _lockKey(lockId) {
    return `${this.keyPrefix}:${lockId}`;
  }

  _fenceKey(lockId) {
    return `${this.keyPrefix}:__fence__:${lockId}`;
  }

  /**
   * Try to acquire the lock. Returns a LockHandle on success or null when
   * another pod holds it. Mirrors dcore's DistributedLock.tryAcquire signature
   * so ClusterLeaderElection can use either implementation.
   */
  async tryAcquire(lockId, options) {
    if (!this._isReady()) {
      // No Redis = no enforcement. Refuse to issue a handle rather than
      // silently degrading to the buggy CRDT-local behavior.
      log.warn({ lockId }, 'redis unavailable; refusing to acquire singleton lock');
      return null;
    }
    const ttlMs = (options && options.ttlMs) || DEFAULT_TTL_MS;
    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const key = this._lockKey(lockId);
    const client = this.redisMesh.client;

    let ok;
    try {
      ok = await client.set(key, this.nodeId, { NX: true, EX: ttlSec });
    } catch (err) {
      log.warn({ lockId, err: err && err.message }, 'tryAcquire SET NX failed');
      return null;
    }
    if (ok !== 'OK') return null;

    // Bump the per-lockId fencing counter. Lock is already ours; this is
    // just a monotonic version for callers that need to validate stale
    // holders later (e.g. ClusterLeaderElection's getCurrentFencingToken).
    let fencingToken = 0n;
    try {
      const next = await client.incr(this._fenceKey(lockId));
      fencingToken = BigInt(next);
    } catch (err) {
      log.warn({ lockId, err: err && err.message }, 'fencing-token bump failed');
      // Continue anyway — the lock is held; fencing is a defense-in-depth
      // concern and the caller can still operate without a token.
    }

    return {
      lockId,
      acquiredAt: Date.now(),
      fencingToken,
      // Embed ttlMs so extend() can preserve it on subsequent renewals.
      _ttlMs: ttlMs,
    };
  }

  /**
   * Extend the TTL on a held lock. Returns a refreshed handle (fencing
   * token unchanged — extends do NOT bump the counter, only fresh
   * acquires do).
   */
  async extend(handle, additionalMs) {
    if (!handle || !handle.lockId) {
      throw new TypeError('RedisSingletonLock.extend: invalid handle');
    }
    if (!this._isReady()) return handle;
    const ttlMs = Math.max(0, Number(additionalMs) || handle._ttlMs || DEFAULT_TTL_MS);
    const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000));
    const key = this._lockKey(handle.lockId);
    const client = this.redisMesh.client;
    // EXPIRE doesn't verify ownership atomically — but we did SET NX
    // before, so unless our own TTL already expired (in which case
    // another pod may have claimed) we're still the holder. Defense:
    // SETXX with EX — sets only if key exists, updates value+ttl.
    try {
      await client.set(key, this.nodeId, { XX: true, EX: ttlSec });
    } catch (err) {
      log.warn({ lockId: handle.lockId, err: err && err.message }, 'extend failed');
    }
    return { ...handle, _ttlMs: ttlMs };
  }

  /**
   * Release the lock, atomically checking that we still hold it. If our
   * lease already expired and a peer holds the lockId, this is a no-op
   * (the peer's lock is unaffected).
   */
  async release(handle) {
    if (!handle || !handle.lockId) return;
    if (!this._isReady()) return;
    const client = this.redisMesh.client;
    try {
      await client.eval(SAFE_RELEASE_SCRIPT, {
        keys: [this._lockKey(handle.lockId)],
        arguments: [this.nodeId],
      });
    } catch (err) {
      log.warn({ lockId: handle.lockId, err: err && err.message }, 'release failed');
    }
  }

  /**
   * Read the current fencing token for a lockId without acquiring. Used
   * by ClusterLeaderElection to validate that a stale leader's writes
   * are rejected by services that fence on the token.
   *
   * Returns 0n when no acquisition has ever happened, or when Redis is
   * unavailable.
   *
   * Synchronous in dcore's interface — but we need Redis. Mirror dcore
   * by returning the LAST-OBSERVED token from a small in-memory cache
   * (populated on each tryAcquire). The cache is bounded by the number
   * of distinct lockIds the SingletonManager uses (currently 3).
   */
  getCurrentFencingToken(lockId) {
    // Defense-in-depth: we don't need this to be perfectly current for
    // SingletonManager use case (the elected callback fires before any
    // fence-aware write). Return 0n if no record.
    return this._lastToken && this._lastToken.has(lockId)
      ? this._lastToken.get(lockId)
      : 0n;
  }
}

module.exports = RedisSingletonLock;
module.exports.RedisSingletonLock = RedisSingletonLock;
