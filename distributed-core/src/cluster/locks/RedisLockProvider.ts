/**
 * RedisLockProvider — distributed lock backend using Redis SET NX / Lua atomic operations.
 *
 * Replaces the removed `src/controlplane/services/locks/LockHttpServer` (hub#1547).
 * LockHttpServer was an in-process HTTP server managing lock state in memory;
 * RedisLockProvider delegates all lock state to Redis, making it safe across
 * Pod restarts and multiple replicas.
 *
 * ## Wiring via ResourceClaim
 *
 * The operator provisions a Redis connection secret from a ResourceClaim with
 * resourceClassName=redis-bitnami (or any Redis provider). The secret is
 * mounted as env vars REDIS_HOST/REDIS_PORT/REDIS_PASSWORD. Pass those to
 * the constructor or supply a pre-connected ioredis client.
 *
 * ## Lock semantics
 *
 * Acquire: SET lock:<lockId> <nodeId>:<token> NX PX <ttlMs>
 * Refresh:  SET lock:<lockId> <nodeId>:<token> XX PX <ttlMs>
 * Release: Lua script — DELETE only if current owner matches (avoids stealing)
 * Fencing:  INCR fence:<lockId> — atomic counter, strictly monotonic
 *
 * These map directly onto the {@link DistributedLock} interface contract
 * (LockHandle, fencingToken, acquire/release/extend).
 */

import { EventEmitter } from 'events';
import { LockHandle, DistributedLockConfig } from './DistributedLock';
import { TimeoutError, NotOwnedError } from '../../common/errors';
import { defaultLogger } from '../../common/logger';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';

/**
 * Minimal Redis client interface — satisfied by ioredis, node-redis, or a test double.
 * We type only the commands RedisLockProvider actually calls so consumers can
 * wrap any Redis client without pulling in ioredis as a peer dep.
 */
export interface RedisClient {
  set(
    key: string,
    value: string,
    nx: 'NX' | 'XX',
    px: 'PX',
    ttlMs: number,
  ): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  eval(script: string, numkeys: number, ...args: string[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  quit(): Promise<void>;
}

export interface RedisLockProviderConfig extends DistributedLockConfig {
  /** Milliseconds before giving up on acquiring a lock. Default: 5000 */
  acquireTimeoutMs?: number;
  /** Milliseconds between acquire retry attempts. Default: 100 */
  retryIntervalMs?: number;
  /** Default TTL for locks. Default: 30000 */
  defaultTtlMs?: number;
  /** Optional metrics registry for lock counters/histograms */
  metrics?: MetricsRegistry;
}

const KEY_PREFIX = 'lock:';
const FENCE_PREFIX = 'fence:';

const RELEASE_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

export class RedisLockProvider extends EventEmitter {
  private readonly redis: RedisClient;
  private readonly localNodeId: string;
  private readonly config: Required<Omit<RedisLockProviderConfig, 'metrics'>>;
  private readonly metrics: MetricsRegistry | null;
  private readonly heldLocks = new Map<string, LockHandle>();
  private readonly ttlTimers = new Map<string, NodeJS.Timeout>();
  private _started = false;

  constructor(redis: RedisClient, localNodeId: string, config: RedisLockProviderConfig = {}) {
    super();
    this.redis = redis;
    this.localNodeId = localNodeId;
    this.metrics = config.metrics ?? null;
    this.config = {
      defaultTtlMs: config.defaultTtlMs ?? 30_000,
      acquireTimeoutMs: config.acquireTimeoutMs ?? 5_000,
      retryIntervalMs: config.retryIntervalMs ?? 100,
    };
  }

  async start(): Promise<void> {
    this._started = true;
  }

  async stop(): Promise<void> {
    this._started = false;
    for (const timer of this.ttlTimers.values()) {
      clearTimeout(timer);
    }
    this.ttlTimers.clear();
    this.heldLocks.clear();
  }

  isStarted(): boolean {
    return this._started;
  }

  async tryAcquire(lockId: string, options?: { ttlMs?: number }): Promise<LockHandle | null> {
    const ttl = options?.ttlMs ?? this.config.defaultTtlMs;
    const start = Date.now();
    const fencingToken = await this._nextFencingToken(lockId);
    const value = `${this.localNodeId}:${fencingToken}`;
    const key = `${KEY_PREFIX}${lockId}`;

    const result = await this.redis.set(key, value, 'NX', 'PX', ttl);
    if (result !== 'OK') {
      this.metrics?.counter('lock.acquire.count', { result: 'fail' }).inc();
      return null;
    }

    const handle: LockHandle = {
      lockId,
      nodeId: this.localNodeId,
      acquiredAt: start,
      expiresAt: start + ttl,
      fencingToken: BigInt(fencingToken),
    };
    this.heldLocks.set(lockId, handle);
    this._scheduleTtl(lockId, ttl);

    this.metrics?.counter('lock.acquire.count', { result: 'success' }).inc();
    this.metrics?.histogram('lock.acquire.latency_ms').observe(Date.now() - start);
    this.metrics?.gauge('lock.hold.gauge').set(this.heldLocks.size);
    return handle;
  }

  async acquire(lockId: string, options?: { ttlMs?: number }): Promise<LockHandle> {
    const deadline = Date.now() + this.config.acquireTimeoutMs;
    while (true) {
      const handle = await this.tryAcquire(lockId, options);
      if (handle !== null) return handle;
      if (Date.now() + this.config.retryIntervalMs > deadline) {
        this.metrics?.counter('lock.acquire.count', { result: 'timeout' }).inc();
        throw new TimeoutError(`acquire lock "${lockId}"`, this.config.acquireTimeoutMs);
      }
      await this._sleep(this.config.retryIntervalMs);
    }
  }

  async release(lockHandle: LockHandle): Promise<void> {
    const { lockId, fencingToken } = lockHandle;
    if (!this.heldLocks.has(lockId)) return;
    this._clearTimer(lockId);
    this.heldLocks.delete(lockId);

    const key = `${KEY_PREFIX}${lockId}`;
    const value = `${this.localNodeId}:${fencingToken}`;
    try {
      await this.redis.eval(RELEASE_SCRIPT, 1, key, value);
    } catch (err) {
      defaultLogger.warn(`[RedisLockProvider] release failed for ${lockId}`, err);
    }
    this.metrics?.gauge('lock.hold.gauge').set(this.heldLocks.size);
  }

  async extend(lockHandle: LockHandle, additionalMs?: number): Promise<LockHandle> {
    const { lockId } = lockHandle;
    if (!this.heldLocks.has(lockId)) {
      throw new NotOwnedError(lockId);
    }
    const extra = additionalMs ?? this.config.defaultTtlMs;
    this._clearTimer(lockId);

    const newFencingToken = await this._nextFencingToken(lockId);
    const key = `${KEY_PREFIX}${lockId}`;
    const value = `${this.localNodeId}:${newFencingToken}`;
    const result = await this.redis.set(key, value, 'XX', 'PX', extra);
    if (result !== 'OK') {
      this.heldLocks.delete(lockId);
      throw new NotOwnedError(lockId);
    }

    const updated: LockHandle = {
      ...lockHandle,
      expiresAt: Date.now() + extra,
      fencingToken: BigInt(newFencingToken),
    };
    this.heldLocks.set(lockId, updated);
    this._scheduleTtl(lockId, extra);
    this.metrics?.counter('lock.extend.count').inc();
    return updated;
  }

  isHeldLocally(lockId: string): boolean {
    return this.heldLocks.has(lockId);
  }

  getHeldLocks(): LockHandle[] {
    return Array.from(this.heldLocks.values());
  }

  /** Returns the current fencing-token counter for `lockId` from Redis. */
  async getCurrentFencingToken(lockId: string): Promise<bigint> {
    const raw = await this.redis.get(`${FENCE_PREFIX}${lockId}`);
    return raw ? BigInt(raw) : 0n;
  }

  private async _nextFencingToken(lockId: string): Promise<number> {
    return this.redis.incr(`${FENCE_PREFIX}${lockId}`);
  }

  private _scheduleTtl(lockId: string, ttlMs: number): void {
    const timer = setTimeout(() => {
      this.heldLocks.delete(lockId);
      this.ttlTimers.delete(lockId);
      this.metrics?.counter('lock.expired.count').inc();
      this.metrics?.gauge('lock.hold.gauge').set(this.heldLocks.size);
    }, ttlMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as NodeJS.Timeout).unref();
    }
    this.ttlTimers.set(lockId, timer as NodeJS.Timeout);
  }

  private _clearTimer(lockId: string): void {
    const timer = this.ttlTimers.get(lockId);
    if (timer) {
      clearTimeout(timer);
      this.ttlTimers.delete(lockId);
    }
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (typeof t === 'object' && t !== null && 'unref' in t) {
        (t as NodeJS.Timeout).unref();
      }
    });
  }
}
