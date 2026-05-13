import { RedisLockProvider, RedisClient } from '../../../../src/cluster/locks/RedisLockProvider';
import { TimeoutError, NotOwnedError } from '../../../../src/common/errors';

// Minimal fake Redis client — no ioredis dependency.
function makeFakeRedis(): RedisClient & {
  store: Map<string, string>;
  fences: Map<string, number>;
  setResult: 'OK' | null;
} {
  const store = new Map<string, string>();
  const fences = new Map<string, number>();
  let setResult: 'OK' | null = 'OK';
  return {
    store,
    fences,
    get setResult() { return setResult; },
    set setResult(v) { setResult = v; },
    async set(_key, _value, _mode, _px, _ttl) { return setResult; },
    async get(key) { return store.get(key) ?? null; },
    async eval(script: string, _n: number, key: string, expectedValue: string) {
      const cur = store.get(key);
      if (cur === expectedValue) { store.delete(key); return 1; }
      return 0;
    },
    async incr(key) {
      const next = (fences.get(key) ?? 0) + 1;
      fences.set(key, next);
      return next;
    },
    async quit() {},
  };
}

describe('RedisLockProvider', () => {
  it('tryAcquire returns a handle when Redis SET NX succeeds', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    const handle = await provider.tryAcquire('resource-a');
    expect(handle).not.toBeNull();
    expect(handle!.lockId).toBe('resource-a');
    expect(handle!.nodeId).toBe('node-1');
    expect(typeof handle!.fencingToken).toBe('bigint');
    expect(provider.isHeldLocally('resource-a')).toBe(true);
  });

  it('tryAcquire returns null when Redis SET NX is contested', async () => {
    const redis = makeFakeRedis();
    redis.setResult = null;
    const provider = new RedisLockProvider(redis, 'node-1');
    const handle = await provider.tryAcquire('resource-a');
    expect(handle).toBeNull();
    expect(provider.isHeldLocally('resource-a')).toBe(false);
  });

  it('acquire retries and succeeds on second attempt', async () => {
    const redis = makeFakeRedis();
    let calls = 0;
    const original = redis.set.bind(redis);
    redis.set = async (...args) => {
      calls++;
      if (calls === 1) return null;
      return original(...args);
    };
    const provider = new RedisLockProvider(redis, 'node-1', { retryIntervalMs: 1 });
    const handle = await provider.acquire('resource-a');
    expect(handle.lockId).toBe('resource-a');
    expect(calls).toBe(2);
  });

  it('acquire throws TimeoutError when deadline exceeded', async () => {
    const redis = makeFakeRedis();
    redis.setResult = null;
    const provider = new RedisLockProvider(redis, 'node-1', {
      acquireTimeoutMs: 50,
      retryIntervalMs: 10,
    });
    await expect(provider.acquire('resource-a')).rejects.toBeInstanceOf(TimeoutError);
  });

  it('release removes from heldLocks and calls Lua release script', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    const handle = await provider.acquire('resource-a');
    expect(provider.isHeldLocally('resource-a')).toBe(true);
    await provider.release(handle);
    expect(provider.isHeldLocally('resource-a')).toBe(false);
  });

  it('release is a no-op when lock is not locally held', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    const orphanHandle = {
      lockId: 'resource-z',
      nodeId: 'node-1',
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 5000,
      fencingToken: 1n,
    };
    await expect(provider.release(orphanHandle)).resolves.toBeUndefined();
  });

  it('extend returns a new handle with an incremented fencing token', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    const handle = await provider.acquire('resource-a');
    const extended = await provider.extend(handle, 10_000);
    expect(extended.fencingToken).toBeGreaterThan(handle.fencingToken);
    expect(provider.isHeldLocally('resource-a')).toBe(true);
  });

  it('extend throws NotOwnedError when lock is not locally held', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    const orphanHandle = {
      lockId: 'resource-z',
      nodeId: 'node-1',
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 5000,
      fencingToken: 1n,
    };
    await expect(provider.extend(orphanHandle)).rejects.toBeInstanceOf(NotOwnedError);
  });

  it('extend throws NotOwnedError when Redis SET XX returns null (lock expired in Redis)', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    const handle = await provider.acquire('resource-a');
    // Force SET XX to fail (simulates Redis TTL expiry)
    redis.set = async () => null;
    await expect(provider.extend(handle)).rejects.toBeInstanceOf(NotOwnedError);
    expect(provider.isHeldLocally('resource-a')).toBe(false);
  });

  it('TTL expiry timer removes lock from heldLocks after ttlMs', async () => {
    jest.useFakeTimers();
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1', { defaultTtlMs: 200 });
    await provider.acquire('resource-a');
    expect(provider.isHeldLocally('resource-a')).toBe(true);
    jest.advanceTimersByTime(201);
    expect(provider.isHeldLocally('resource-a')).toBe(false);
    jest.useRealTimers();
  });

  it('stop clears all held locks and timers', async () => {
    const redis = makeFakeRedis();
    const provider = new RedisLockProvider(redis, 'node-1');
    await provider.acquire('resource-a');
    await provider.acquire('resource-b');
    expect(provider.getHeldLocks()).toHaveLength(2);
    await provider.stop();
    expect(provider.getHeldLocks()).toHaveLength(0);
    expect(provider.isStarted()).toBe(false);
  });
});
