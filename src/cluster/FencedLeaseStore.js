'use strict';

/**
 * FencedLeaseStore — keyed fenced ownership over one Redis, built on
 * distributed-core's `FencedLease` (`distributed-core/cluster/leases`,
 * v0.48.0). Replaces the hand-rolled `RedisLeaseStore` + `LeasedKVLock`
 * pair, which had no fencing: a stale owner whose renewals had stopped
 * landing kept acting as owner until its next failed heartbeat, and nothing
 * downstream could tell its writes from the new owner's.
 *
 * What the library gives us (see its FencedLease contract tests):
 *   - `acquire()` is `SET key owner NX PX leaseMs` + `INCR key:fence` in one
 *     script, so every successful acquire of a key returns a strictly larger
 *     fencing token than every earlier acquire of that key.
 *   - the lease fences itself permanently the moment it cannot prove it
 *     still owns the key (renewal refused/failed, local deadline passed,
 *     connection ended). `isLive()` checks the deadline itself.
 *
 * What this module adds for the SFU:
 *   - one store per key namespace (channel owner, room affinity, singleton
 *     groups), with `acquire(key, { owner, onFence })` returning `null` on
 *     contention instead of throwing;
 *   - `read(key)` for the room-affine placement strategy (peek without
 *     racing);
 *   - `currentToken(key)` / `isCurrentToken(key, token)` so a peer that
 *     receives an ownership-guarded write (a mesh pipe produce) can reject a
 *     stale owner's token against Redis even if it never heard of the new
 *     owner;
 *   - `releaseIfOwner(key, owner)` compare-and-delete, used to reclaim a
 *     lease left behind by this node's previous incarnation.
 *
 * Single Redis primary only (the library's scripts touch two keys).
 */

const {
  FencedLease,
  LeaseHeldError,
  FENCED_LEASE_SCRIPTS,
} = require('distributed-core/cluster/leases');

/**
 * Adapt a node-redis v4/v5 client to the library's `LeaseRedis` port.
 * `onUnavailable` fires on `end` (the client gave up the socket); renewals
 * that stall during a reconnect are bounded by the lease deadline anyway.
 *
 * @param {object} client node-redis client (must be connected)
 * @returns {{ command: (...args: string[]) => Promise<unknown>, onUnavailable: Function }}
 */
function nodeRedisLeasePort(client) {
  if (!client || typeof client.sendCommand !== 'function') {
    throw new Error('nodeRedisLeasePort: a node-redis client with sendCommand() is required');
  }
  return {
    command: (...args) => client.sendCommand(args.map(String)),
    onUnavailable(handler) {
      if (typeof client.on !== 'function') return () => undefined;
      const onEnd = () => handler();
      client.on('end', onEnd);
      return () => {
        try {
          if (typeof client.off === 'function') client.off('end', onEnd);
          else if (typeof client.removeListener === 'function') client.removeListener('end', onEnd);
        } catch (_) { /* best-effort */ }
      };
    },
  };
}

class FencedLeaseStore {
  /**
   * @param {object} opts
   * @param {object} [opts.redis]        LeaseRedis port (`command(...args)`).
   * @param {object} [opts.client]       node-redis client; adapted when `redis` is absent.
   * @param {string} [opts.keyPrefix=''] Namespace prepended to every key.
   * @param {number} [opts.leaseMs=30000] Default lease length (>= 300).
   * @param {object} [opts.logger]       pino-shaped logger (optional).
   */
  constructor({ redis, client, keyPrefix = '', leaseMs = 30000, logger } = {}) {
    if (!redis && !client) throw new Error('FencedLeaseStore: redis port or node-redis client is required');
    this.redis = redis || nodeRedisLeasePort(client);
    this.keyPrefix = keyPrefix;
    this.leaseMs = leaseMs;
    this.logger = logger || null;
  }

  key(rawKey) {
    if (typeof rawKey !== 'string' || !rawKey) {
      throw new Error('FencedLeaseStore: key must be a non-empty string');
    }
    return `${this.keyPrefix}${rawKey}`;
  }

  tokenKey(rawKey) {
    return `${this.key(rawKey)}:fence`;
  }

  /**
   * Try to become the owner of `rawKey`.
   *
   * @param {string} rawKey
   * @param {object} opts
   * @param {string} opts.owner                 Owner string stored in Redis.
   * @param {(event: object) => void} [opts.onFence] Called once when the lease stops being live.
   * @param {number} [opts.leaseMs]
   * @returns {Promise<{ lease: FencedLease, token: number } | null>} null when another owner is live.
   */
  async acquire(rawKey, { owner, onFence, leaseMs } = {}) {
    if (!owner) throw new Error('FencedLeaseStore.acquire: owner is required');
    const lease = new FencedLease({
      redis: this.redis,
      key: this.key(rawKey),
      owner,
      leaseMs: Math.max(300, Math.floor(leaseMs || this.leaseMs)),
      logger: this.logger
        ? { warn: (msg, err) => this.logger.warn({ err: err && err.message }, msg) }
        : undefined,
    });
    let token;
    try {
      token = await lease.acquire();
    } catch (err) {
      if (err instanceof LeaseHeldError) return null;
      throw err;
    }
    if (typeof onFence === 'function') lease.onFence(onFence);
    return { lease, token };
  }

  /**
   * Peek at the current owner without acquiring. `expiresAt` is derived
   * from the key's remaining TTL. Returns null when the key is absent.
   */
  async read(rawKey) {
    const key = this.key(rawKey);
    const owner = await this.redis.command('GET', key);
    if (owner == null) return null;
    let ttl = -1;
    try { ttl = Number(await this.redis.command('PTTL', key)); } catch (_) { /* best-effort */ }
    return {
      owner: String(owner),
      expiresAt: Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl : 0,
    };
  }

  /** The latest fencing token handed out for `rawKey` (0 when never acquired). */
  async currentToken(rawKey) {
    const raw = await this.redis.command('GET', this.tokenKey(rawKey));
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /**
   * True when `token` is the newest token for `rawKey` (or newer — a token
   * from the future cannot exist, but we do not punish clock-free races).
   * A stale owner's token is strictly smaller than the counter.
   */
  async isCurrentToken(rawKey, token) {
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n <= 0) return false;
    return n >= await this.currentToken(rawKey);
  }

  /** Compare-and-delete; true when the key named `owner` and was deleted. */
  async releaseIfOwner(rawKey, owner) {
    if (!owner) return false;
    const reply = await this.redis.command(
      'EVAL', FENCED_LEASE_SCRIPTS.RELEASE, '1', this.key(rawKey), owner,
    );
    return Number(reply) === 1;
  }
}

module.exports = FencedLeaseStore;
module.exports.FencedLeaseStore = FencedLeaseStore;
module.exports.nodeRedisLeasePort = nodeRedisLeasePort;
