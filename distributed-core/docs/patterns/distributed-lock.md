# Pattern — distributed lock

The library exports three lock implementations and one convenience wrapper.
Choose based on your runtime topology:

| Implementation | Best for | Requires |
|---|---|---|
| `RedisLockProvider` | Production multi-node | Redis (ioredis / node-redis) |
| `DistributedLock` | In-cluster dev / single Cluster | `EntityRegistry` (cluster gossip) |
| `QuorumDistributedLock` | Multi-node with majority-ack | PubSubManager + cluster members |
| `ScopedLock` | Namespace isolation (any backend) | Any of the above |

All three backends expose the same `acquire` / `tryAcquire` / `release` API
and return a `LockHandle` you pass back to release.

## RedisLockProvider — production pattern

```ts
import Redis from 'ioredis';
import { RedisLockProvider } from 'distributed-core';

const redis   = new Redis(process.env.REDIS_URL);
const lockProvider = new RedisLockProvider(redis, localNodeId, {
  defaultTtlMs:      30_000,   // lock held for at most 30 s if not released
  acquireTimeoutMs:   5_000,   // give up after 5 s of spinning
  retryIntervalMs:      100,   // poll Redis every 100 ms
});

// Acquire and always release in a try/finally block:
const handle = await lockProvider.acquire('resource:job-42');
try {
  await processJob(jobId);
} finally {
  await lockProvider.release(handle);
}
```

`acquire` polls until the lock is free or `acquireTimeoutMs` elapses, then
throws. Use `tryAcquire` when you want a non-blocking single attempt:

```ts
const handle = await lockProvider.tryAcquire('resource:job-42', { ttlMs: 10_000 });
if (!handle) {
  // Lock held by another node — skip or enqueue
  return;
}
try {
  await processJob(jobId);
} finally {
  await lockProvider.release(handle);
}
```

### Fencing tokens

`LockHandle.fencingToken` is a monotonically increasing `bigint`. Pass it to
storage or downstream services to detect and reject stale writes from a node
that lost its lock mid-operation:

```ts
await db.update({ id: jobId, fencingToken: handle.fencingToken, ... });
// Storage layer rejects writes with a lower fencingToken than last seen.
```

## DistributedLock — in-cluster / dev pattern

`DistributedLock` persists lock state through the `EntityRegistry` (cluster
gossip). Safe for single-cluster dev; do not use in multi-cluster production.

```ts
import { DistributedLock } from 'distributed-core';

const lock = new DistributedLock({
  registry:    clusterManager.entityRegistry,
  localNodeId: clusterManager.localNodeId,
  defaultTtlMs: 15_000,
});

const handle = await lock.acquire('cron:nightly-export');
try {
  await runNightlyExport();
} finally {
  await lock.release(handle);
}
```

## QuorumDistributedLock — majority-ack pattern

`QuorumDistributedLock` requires a majority of cluster members to acknowledge
the acquire before granting the lock. Use when you need linearizable mutual
exclusion across nodes without a Redis dependency.

```ts
import { QuorumDistributedLock } from 'distributed-core';

const qLock = new QuorumDistributedLock(pubSubManager, clusterManager, {
  acquireTimeoutMs: 8_000,
});
await qLock.initialize();

const handle = await qLock.acquire('leader:shard-0');
try {
  await doLeaderWork();
} finally {
  await qLock.release(handle);
}
```

Requires all participating nodes to run a `QuorumDistributedLock` instance
with the same `pubSubManager`. Each `acquire` broadcasts a `LOCK_REQUEST`
and waits for majority `LOCK_GRANT` responses before proceeding.

## ScopedLock — namespace isolation

Wrap any lock backend with `ScopedLock` to prefix all lock IDs, preventing
accidental cross-subsystem collisions in shared environments:

```ts
import { ScopedLock } from 'distributed-core';

const billingLock = new ScopedLock(lockProvider, 'billing');
const catalogLock = new ScopedLock(lockProvider, 'catalog');

// Both reference their own keyspace:
// billingLock.acquire('invoice-99')  → Redis key: "lock:billing:invoice-99"
// catalogLock.acquire('item-42')     → Redis key: "lock:catalog:item-42"

const handle = await billingLock.acquire('invoice-99');
try {
  await processInvoice(99);
} finally {
  await billingLock.release(handle);
}
```

`ScopedLock` exposes the same `acquire` / `tryAcquire` / `release` interface
and forwards every call to its backing lock with the prefix applied.

## Common error patterns

| Scenario | Behaviour | Recommended handling |
|---|---|---|
| `acquire` times out | Throws `Error('lock acquire timed out')` | Catch and surface to caller as a `429`-equivalent |
| `tryAcquire` miss | Returns `null` | Check null; skip, retry, or enqueue |
| TTL expires before `release` | Lock auto-expires; next acquirer gets a higher fencing token | Always use `try/finally`; tune `defaultTtlMs` ≫ expected hold duration |
| Redis disconnects mid-hold | Lock TTL expires; eventually safe | Use TTL + connection-aware health checks; avoid indefinite holds |
