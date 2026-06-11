# Anti-stampede → dcore RedisRateLimitStore Migration Plan

## TL;DR

There is **exactly one anti-stampede site** in LVS: `ChannelRouter._checkClaimWindow()` at
`src/cluster/ChannelRouter.js:1257–1274`. The current implementation is a bare Redis
`INCR` + `EXPIRE` pair — not atomic. `RedisRateLimitStore` is already exported from the
pinned dcore `distributed-core@0.40.1` root barrel and is in `dist/`. **The migration is
clean, but a thin node-redis v4 → ioredis-style adapter shim is required** before
`RedisRateLimitStore` can accept LVS's existing redis client. One day of work.

---

## 1. Migration Sites

| # | File | Lines | Structure | Scope | Trigger | TTL / Expiry |
|---|------|-------|-----------|-------|---------|--------------|
| 1 | `src/cluster/ChannelRouter.js` | 56, 1257–1274 | `this._redisClient` (node-redis v4) | Per-target-pod, cluster-wide | Every placement decision that would redirect to a remote pod (i.e., `result.redirect !== this.nodeId`) | 10s sliding window via `EXPIRE` on every `INCR` |

### Site 1 — `_checkClaimWindow(targetNodeId)`

```
// Current implementation (ChannelRouter.js:1257–1274)
async _checkClaimWindow(targetNodeId) {
  if (!this._redisClient || !targetNodeId) return true;
  const WINDOW_SEC = 10;
  const key = `placement-claim-window:${targetNodeId}`;
  try {
    const count = await this._redisClient.incr(key);
    await this._redisClient.expire(key, WINDOW_SEC);  // ← NOT atomic with INCR
    return Number(count) <= MAX_INFLIGHT_CLAIMS;       // MAX_INFLIGHT_CLAIMS = 8
  } catch (err) {
    // fail-open: allow redirect on any Redis error
    return true;
  }
}
```

**Scope:** Per-target-node counter, shared across all pods in the cluster.
**Semantics:** Sliding-window (not fixed-window) count. INCR then EXPIRE is **not
atomic** — under extreme concurrency a window could leak because EXPIRE slides the
TTL on every INCR rather than only on the first. This is the defect `RedisRateLimitStore`
fixes inherently via its single-EVAL Lua path.

**The counter is NOT decremented when a placement succeeds** — it purely counts how many
redirects each target has received in the current 10s window, acting as a proxy for
in-flight concurrent claim attempts. When the bucket exhausts, future WHIP requests
claim locally (lease race) instead of adding more load to the target pod.

**Decremented:** Never explicitly; expires naturally after WINDOW_SEC.

**Mapping to token-bucket semantics:**
- `capacity` = MAX_INFLIGHT_CLAIMS = 8 (burst)
- `refillRate` = 8 tokens / 10 seconds = 0.8 tokens/s
- `maxBurstSeconds` = 10 (so `maxTokens = min(8, 0.8*10) = 8`)
- Key format: currently `placement-claim-window:<nodeId>` → would become `rl:claim-window:<nodeId>`
  (or any chosen `keyPrefix`)

**No other local Map/Set-based stampede counters exist.** The search for
`StampedeGuard`, `inflightClaims`, `pendingClaims`, `MAX_INFLIGHT_CLAIMS` (outside
the single constant + call site) returned only this file.

---

## 2. dcore `RedisRateLimitStore` API Summary

**Source:** `distributed-core/src/cluster/admission/RateLimitStore.ts`
**Exported from:** root barrel `require('distributed-core')` as `RedisRateLimitStore`
(confirmed in `dist/index.js:481`). Available at current pin `e1a798fc` (v0.40.1).

### Constructor

```typescript
new RedisRateLimitStore({
  client: RateLimitRedisClient,  // ioredis duck-type (see below)
  capacity: number,              // max tokens / bucket ceiling
  refillRate: number,            // tokens added per second
  maxBurstSeconds?: number,      // cap: maxTokens = min(capacity, refillRate * maxBurstSeconds). Default 300.
  keyPrefix?: string,            // Redis key prefix. Default 'rl'. Key = `${keyPrefix}:${key}`
})
```

### Methods

| Method | Signature | Returns | Notes |
|--------|-----------|---------|-------|
| `take` | `(key: string, cost?: number): Promise<RateLimitTakeResult>` | `{ allowed: boolean, remaining: number, retryAfterMs: number }` | Atomic single EVAL. `cost` defaults to 1. |
| `reset` | `(key: string): Promise<void>` | void | DEL on the prefixed key. |

### Algorithm

Token-bucket (leaky-bucket variant). Single Lua EVAL per `take()`:
1. Reads `{tokens, lastRefillAt}` HMGET.
2. Applies elapsed-time refill.
3. Consumes `cost` tokens or returns blocked with `retryAfterMs`.
4. Writes back via HMSET + EXPIRE (`max(60, ceil((maxTokens/refillRate)*2))` seconds, sliding).

**Not a fixed-window counter** — it's a continuous token-bucket. For stampede detection
this is strictly better than the current INCR+EXPIRE pair because the Lua script is
atomic and the bucket naturally self-drains between windows.

### Wire Format

Redis key: `${keyPrefix}:${key}` — a HASH with fields `tokens` (float string) and
`lastRefillAt` (integer ms timestamp). TTL is set on every `take()`.

### Required Redis Client Interface

```typescript
interface RateLimitRedisClient {
  eval(script: string, numKeys: number, ...args: Array<string|number>): Promise<unknown>;
  del(key: string): Promise<unknown>;
}
```

**This is the ioredis positional signature** (`eval(script, numKeys, ...args)`). LVS uses
**node-redis v4** whose `eval` signature is `eval(script, { keys: [], arguments: [] })`.
**A thin adapter is required** — see migration step below.

---

## 3. Migration Mapping

| Current field | Current value | New field | New value |
|---|---|---|---|
| `this._redisClient` | node-redis v4 client | `this._claimWindowStore` | `new RedisRateLimitStore(...)` |
| Redis key | `placement-claim-window:<nodeId>` | Redis key | `lvs:rl:claim-window:<nodeId>` (new prefix avoids collision during rolling deploy) |
| Expiry | WINDOW_SEC=10s TTL reset on every INCR (non-atomic sliding) | Expiry | `max(60, ceil((8/0.8)*2)) = max(60, 20) = 60s` auto-TTL per dcore formula |
| Check | `count <= 8` → allow | Check | `result.allowed` → allow |
| Fail-open | `catch` returns `true` | Fail-open | Preserve identical `catch` → `return true` |

### Adapter shim for node-redis v4

`RedisRateLimitStore.eval` requires ioredis positional args; node-redis v4 uses named
args. The simplest path — a six-line wrapper on `this._redisClient` — already matches
the pattern used in `src/services/quotaEnforcer.js:159–163`:

```js
// Adapter (inline or extract to src/cluster/nodeRedisRateLimitAdapter.js)
function makeRateLimitClient(nodeRedisClient) {
  return {
    eval(script, numKeys, ...args) {
      const keys = args.slice(0, numKeys);
      const arguments_ = args.slice(numKeys).map(String);
      return nodeRedisClient.eval(script, { keys, arguments: arguments_ });
    },
    del(key) {
      return nodeRedisClient.del(key);
    },
  };
}
```

### Where to hold the store

`ChannelRouter` already owns `this._redisClient`. Add `this._claimWindowStore` as a
second field, constructed in the constructor alongside `this._leaseStore`:

```js
// In ChannelRouter constructor, after the leaseStore block (line ~254):
if (deps.claimWindowStore) {
  this._claimWindowStore = deps.claimWindowStore;
} else if (deps.redisClient) {
  this._claimWindowStore = new RedisRateLimitStore({
    client: makeRateLimitClient(deps.redisClient),
    capacity: MAX_INFLIGHT_CLAIMS,       // 8
    refillRate: MAX_INFLIGHT_CLAIMS / 10, // 0.8 tokens/s → 8 tokens per 10s window
    maxBurstSeconds: 10,
    keyPrefix: 'lvs:rl:claim-window',
  });
} else {
  this._claimWindowStore = null;
}
```

This follows the exact dependency-injection pattern already used for `leaseStore` and
`roomLeaseStore`, so tests can inject `InMemoryRateLimitStore` without a real Redis
client.

### Updated `_checkClaimWindow`

```js
async _checkClaimWindow(targetNodeId) {
  if (!this._claimWindowStore || !targetNodeId) return true;
  try {
    const result = await this._claimWindowStore.take(targetNodeId);
    return result.allowed;
  } catch (err) {
    this.logger.debug({ targetNodeId, err: err && err.message },
      'anti-stampede counter check failed — allowing redirect');
    return true;
  }
}
```

`this._redisClient` is still held for any future use but the anti-stampede path no
longer touches it directly. If `_redisClient` has no other callers after the migration
(verify with grep), remove it from the constructor as cleanup.

---

## 4. Step-by-Step Ship Plan

### Step 0 — Confirm no other `_redisClient` callers in ChannelRouter (pre-check)

```sh
grep -n "_redisClient\|this\._redis" src/cluster/ChannelRouter.js
```

Expected: only lines 231 (field init) and 1258 (`_checkClaimWindow`). If additional
callers exist, handle them before removing the field.

### Step 1 — Add adapter + import to ChannelRouter.js

1. Add `const { RedisRateLimitStore } = require('distributed-core');` near the
   existing `require('distributed-core/cluster/locks')` import (line 43).
2. Add the `makeRateLimitClient` adapter function (6 lines) near the top constants.
3. In the constructor, add `this._claimWindowStore` after the `_roomLeaseStore` block
   (around line 254), using the config shown above.
4. Optionally add `deps.claimWindowStore` injection point for test override.

### Step 2 — Replace `_checkClaimWindow` body

Swap to the `this._claimWindowStore.take(targetNodeId)` form (see §3 above). Keep the
fail-open catch.

### Step 3 — Update channel-router-load-aware tests

The load-aware test (`test/cluster/channel-router-load-aware.test.js`) constructs
`ChannelRouter` with `leaseStore` injected but no `redisClient`, so `_claimWindowStore`
will be `null` and `_checkClaimWindow` returns `true` — **existing tests are
unaffected** by default.

Add a new test block (in the same file or a new
`test/cluster/channel-router-stampede.test.js`) that:
- Injects an `InMemoryRateLimitStore` as `deps.claimWindowStore`.
- Issues 9 concurrent placements toward a remote target.
- Asserts the 9th returns `owned: true` (local fallback) not a redirect.
- Asserts the 10th after a simulated 10s refill allows redirect again.

```js
import { InMemoryRateLimitStore } from 'distributed-core';
// Instantiate with capacity=8, refillRate=0.8, maxBurstSeconds=10
```

### Step 4 — Run existing unit tests

```sh
node test/run-unit-tests.js 2>&1 | tail -30
```

Watch for regressions in `channel-router.test.js` and `channel-router-load-aware.test.js`.
The 6 pre-existing fails (quota-enforcer, quotaMiddleware, self-healing, chatBans,
worker-pool, worker-restart) are unrelated — treat as baseline noise.

### Step 5 — Deploy consideration (rolling restart safety)

**During a rolling deploy**, pods running old code use the bare `placement-claim-window:<nodeId>`
INCR key while new pods use `lvs:rl:claim-window:<nodeId>` (HMSET hash shape). The two
key namespaces do not conflict — old pods ignore the new hash key and vice versa.
**No backfill or migration of existing Redis keys is needed.** The old keys expire
naturally at their 10s TTL.

The window where mixed-version pods coexist is bounded by the rolling restart speed
(typically < 5 minutes). During that window, the anti-stampede gate operates with
per-version isolation rather than cluster-wide consensus, which is a temporary
weakening acceptable given the gate is fail-open anyway.

### Step 6 — Remove `this._redisClient` if no other callers

After step 2, if `_redisClient` has no remaining callers in `ChannelRouter.js`, remove:
- The constructor comment (line 228–231)
- The field assignment (line 231)
- The constructor `deps.redisClient` comment from the JSDoc

This is cosmetic cleanup, not blocking for ship.

---

## 5. Test Coverage Gaps

| Gap | Severity | Recommendation |
|-----|----------|----------------|
| No existing test exercises `_checkClaimWindow` at all (confirmed by grep — zero hits in `test/`) | High | Add `test/cluster/channel-router-stampede.test.js` (see step 3) |
| Load-aware tests pass `redisClient: undefined`, so `_claimWindowStore = null` → always allow | Medium | Tests remain valid post-migration; new tests cover the bucket path |
| No test verifies refill-after-exhaustion restores redirects | Medium | Cover in new test with `InMemoryRateLimitStore` + fake timer |
| No integration test for cluster-wide stampede suppression (multi-pod) | Low | Deferred to e2e Playwright harness; unit test with shared `InMemoryRateLimitStore` instance is sufficient for correctness |

---

## 6. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| node-redis v4 `eval` adapter breaks silently | Low | Medium | The `quotaEnforcer.js` dual-shim (lines 159–163) already covers this path for LVS in production; copy the same pattern. Add test with `FakeRedisClient` that verifies the positional→named rewrite. |
| Token-bucket semantics differ from INCR+EXPIRE (refill vs fixed window) | Low | Low | Token-bucket is strictly better — it prevents "first 8 in 1ms then 0 until reset" burst cliff. Bucket drains gradually; if anything it allows more redirects than the old window at low rates. |
| `maxTokens = min(8, 0.8*10) = 8` — dcore TTL formula gives 60s instead of 10s | Low | Low | The bucket auto-expires at 60s (dcore floor), not 10s. Under normal traffic the key is touched continuously and the TTL slides. Abandoned keys (no WHIP traffic) survive 60s vs. 10s — harmless Redis memory overhead. If the 10s cleanup is load-bearing for other consumers, keep `WINDOW_SEC=10` by setting `maxBurstSeconds=10` and relying on the `max(60, ceil((8/0.8)*2)) = 60s` floor. |
| `_redisClient` removal breaks ClusterAdapter or other callers | Medium | High | **Must grep before removing.** If `_redisClient` is read elsewhere (e.g., future metrics or lease-store bypass), keep the field, just stop using it in `_checkClaimWindow`. |
| Rolling deploy split-brain on key namespace | Low | Low | Two-namespace isolation during rolling restart is acceptable; both paths are fail-open on Redis errors. See step 5. |
| dcore pin not bumped (current pin `e1a798fc` = v0.40.1) | None | None | `RedisRateLimitStore` is confirmed present in `dist/cluster/admission/RateLimitStore.js` at the current pin. No bump required. |

---

## 7. Files Changed

| File | Change |
|------|--------|
| `src/cluster/ChannelRouter.js` | Add `require('distributed-core')`, `makeRateLimitClient` adapter, `this._claimWindowStore` field, replace `_checkClaimWindow` body |
| `test/cluster/channel-router-stampede.test.js` | New: stampede gate unit tests with `InMemoryRateLimitStore` injection |

Total LOC delta: ~+40 lines in ChannelRouter (net: +20 after removing old `_checkClaimWindow` body), ~+80 in new test file.
