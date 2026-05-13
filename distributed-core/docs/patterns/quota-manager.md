# Quota Manager

Use `InMemoryQuotaManager` to enforce per-identity (per-tenant, per-user, or
per-client) throughput and storage limits on a message queue. Each identity
gets its own token bucket so a noisy tenant can't starve others.

## When to use

| Scenario | Guidance |
|---|---|
| Multi-tenant SaaS: cap msgs/sec per tenant | `setQuota(tenantId, { produceMsgsPerSec: 100 })` |
| Storage cap per user | `recordStorage(userId, messageBytes)` before enqueue |
| Tiered plans (free vs paid) | `setQuota` with different limits per tier at signup/upgrade |
| Ops: inspect current throttle state | `listQuotas()` → `QuotaRow[]` with live token counts |

**Don't use when:** all producers share a single limit. Use a single shared
`RateLimiter` for that case; `QuotaManager` is designed for N independent
per-identity buckets.

## Setup

```ts
import { InMemoryQuotaManager } from 'distributed-core';

const quotaManager = new InMemoryQuotaManager();

// Set limits for a tenant (call on tenant creation or plan change)
await quotaManager.setQuota('tenant-abc', {
  produceMsgsPerSec: 100,  // produce cap
  consumeMsgsPerSec: 200,  // consume cap (often higher than produce)
  produceBurst: 500,       // burst capacity (default = 1 second's worth)
  storageBytes: 1_073_741_824, // 1 GiB cap
});
```

`setQuota` resets the token bucket — call it at tier changes, not on every
request.

## Checking quotas in the produce path

```ts
async function enqueueMessage(tenantId: string, message: JobPayload) {
  // 1. Check throughput quota
  const rateCheck = await quotaManager.checkProduce(tenantId, 1);
  if (!rateCheck.allowed) {
    throw new TooManyRequestsError(`rate limit; retry in ${rateCheck.retryAfterMs}ms`);
  }

  // 2. Check storage quota
  const bytes = Buffer.byteLength(JSON.stringify(message));
  const storageCheck = await quotaManager.recordStorage(tenantId, bytes);
  if (!storageCheck.allowed) {
    throw new StorageQuotaError(`storage quota exceeded (${storageCheck.bytesAfter} bytes used)`);
  }

  // 3. Enqueue
  await queue.enqueue(tenantId, message);
}
```

`checkProduce(identity, count)` consumes `count` tokens from the produce
bucket. When the bucket is empty, `allowed: false` and `retryAfterMs` tells
the caller how long to wait for the bucket to refill.

`recordStorage` is a **check-and-add**: it advances the counter only on
success. On rejection the counter is unchanged — no need to roll back.

## Releasing storage on delete

```ts
async function deleteMessage(tenantId: string, messageBytes: number) {
  await queue.delete(tenantId, messageId);
  await quotaManager.releaseStorage(tenantId, messageBytes);
}
```

`releaseStorage` accepts negative `delta` and does not enforce the cap — safe
to call unconditionally on deletion.

## Identities with no quota set

`checkProduce` / `checkConsume` / `recordStorage` always return `allowed:
true` when the identity has no quota configured. This means adding
`QuotaManager` to an existing system is additive: existing tenants without
explicit limits are unaffected until you call `setQuota` for them.

## Token bucket mechanics

`produceMsgsPerSec: 100` creates a bucket that refills 100 tokens/second.
`produceBurst` sets the bucket capacity (default: `produceMsgsPerSec`, i.e.
one full second of burst). A cold bucket starts full.

```
Bucket capacity = produceBurst (default = produceMsgsPerSec)
Refill rate     = produceMsgsPerSec tokens / second
On checkProduce(n): consume n tokens, lazy-refill since last check
```

`retryAfterMs` is computed from the current token deficit and refill rate —
pass it in a `Retry-After` HTTP header or a `x-retry-after-ms` gRPC trailer.

## Admin visibility

```ts
const rows = await quotaManager.listQuotas();
// → [{ identity, limits, usage: { produceTokensAvailable, storageBytes, ... } }]

// Expose in admin endpoint
app.get('/admin/quotas', async (_req, res) => {
  res.json(await quotaManager.listQuotas());
});
```

Wire `getUsage(tenantId).produceTokensAvailable` into `QueueMetrics` or
`MetricsRegistry` as a gauge to alert when tenants are consistently
token-starved.

## Operational notes

- **In-memory only.** `InMemoryQuotaManager` is per-process. For
  cluster-wide quotas, back the quota state with a Raft-replicated state
  machine so all replicas enforce the same limits.
- **`setQuota` resets the bucket.** Upgrading a tenant's plan resets their
  token count to the new bucket capacity. If you want a smooth upgrade (carry
  over existing tokens), call `getUsage` first and seed the new bucket
  accordingly at the application layer.
- **Cardinality.** One `IdentityState` entry per identity. Purge inactive
  tenants with `clearQuota` to avoid unbounded memory growth.

---

## RateLimiter — single shared token bucket

For a single rate-limited resource (not per-identity), use `RateLimiter`
directly instead of `InMemoryQuotaManager`:

```ts
import { RateLimiter } from 'distributed-core';
import type { RateLimiterConfig, RateLimitResult } from 'distributed-core';

const limiter = new RateLimiter({
  maxRequests: 100,        // sustained rate: 100 requests per windowMs
  windowMs: 1_000,         // 1 second window
  burstLimit: 150,         // allow up to 150 tokens on burst (default: maxRequests)
  maxBuckets: 10_000,      // max distinct keys before idle eviction (default)
  idleEvictMs: 300_000,    // evict idle buckets after 5 min (default)
});

// Check and consume a token for a key
const result: RateLimitResult = limiter.check('endpoint:/publish');
if (!result.allowed) {
  res.status(429).json({
    retryAfter: result.retryAfter,   // ms to wait before retrying
    resetAt: result.resetAt,         // epoch ms when the bucket refills
  });
  return;
}
// result.remaining — tokens remaining in this window

// Reset a key's bucket (e.g. after client authentication change)
limiter.reset('endpoint:/publish');

// Current number of tracked keys
const buckets: number = limiter.getBucketCount();
```

`RateLimiter` uses a token-bucket algorithm: tokens refill continuously at
`maxRequests / windowMs` per ms, capped at `burstLimit`. Idle buckets (no
`check()` calls for `idleEvictMs`) are evicted lazily to prevent unbounded
memory growth when the key space is large.
