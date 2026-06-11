'use strict';

/**
 * Unit tests for ChannelRouter._checkClaimWindow() — stampede gate.
 *
 * Uses InMemoryRateLimitStore (from dcore) injected via deps.claimWindowStore
 * so these tests run entirely in-process with no Redis requirement.
 *
 * Coverage:
 *   1. Allow up to MAX_INFLIGHT_CLAIMS (8) concurrent redirects; suppress excess.
 *   2. Bucket exhaustion → local fallback (owned=true on local router).
 *   3. Refill after elapsed time restores redirect allowance.
 *   4. Fail-open: _checkClaimWindow returns true when store.take() throws.
 *   5. _checkClaimWindow returns true when no store is configured (null store).
 */

const assert = require('assert');
const { EventEmitter } = require('events');
const { InMemoryRateLimitStore } = require('distributed-core');

const MAX_INFLIGHT_CLAIMS = 8; // must match ChannelRouter.js line 56

// ── Minimal fakes (same shape as channel-router-load-aware.test.js) ─────────

function makeMemoryLeaseStore() {
  const store = new Map();
  return {
    async tryClaim(key, { owner, expiresAt }) {
      const cur = store.get(key);
      if (cur && cur.expiresAt > Date.now()) return false;
      store.set(key, { owner, expiresAt });
      return true;
    },
    async renewIfOwner(key, owner, newExpiresAt) {
      const cur = store.get(key);
      if (!cur || cur.owner !== owner) {
        const err = new Error('lease lost'); err.code = 'LEASE_LOST'; throw err;
      }
      cur.expiresAt = newExpiresAt;
    },
    async releaseIfOwner(key, owner) {
      const cur = store.get(key);
      if (cur && cur.owner === owner) store.delete(key);
    },
  };
}

class FakeResourceRouter extends EventEmitter {
  constructor(localNodeId) {
    super();
    this.localNodeId = localNodeId;
    this._byId = new Map();
    this._versionCounter = 0;
  }
  isLocal(id) { const h = this._byId.get(id); return !!h && h.ownerNodeId === this.localNodeId; }
  async claim(id, options = {}) {
    if (this._byId.has(id)) throw new Error(`Already owned: ${id}`);
    this._versionCounter += 1;
    const h = { resourceId: id, ownerNodeId: this.localNodeId, metadata: options.metadata || {}, claimedAt: Date.now(), version: this._versionCounter };
    this._byId.set(id, h);
    this.emit('resource:claimed', h);
    return h;
  }
  async release(id) {
    const h = this._byId.get(id);
    if (!h) return;
    this._byId.delete(id);
    this.emit('resource:released', h);
  }
  async route(id) {
    const h = this._byId.get(id);
    if (!h) return null;
    return { nodeId: h.ownerNodeId, isLocal: h.ownerNodeId === this.localNodeId };
  }
  getAllResources() { return [...this._byId.values()]; }
  getOwnedResources() { return [...this._byId.values()].filter(h => h.ownerNodeId === this.localNodeId); }
}

function makeFakeCluster(localNodeId) {
  const router = new FakeResourceRouter(localNodeId);
  const membership = new Map();
  membership.set(localNodeId, {
    id: localNodeId,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    metadata: { tags: { browserUrl: `http://fake-${localNodeId}:3001` } },
  });
  return {
    router,
    clusterManager: { getMembership: () => membership, localNodeId },
  };
}

const NOOP_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => NOOP_LOGGER,
};

const ChannelRouter = require('../../src/cluster/ChannelRouter');

/**
 * Build a ChannelRouter with an InMemoryRateLimitStore injected as the
 * claim-window store.  A shared store instance across routers simulates
 * the cross-pod Redis-backed bucket in production.
 */
function makeRouterWithStore(nodeId, claimWindowStore, opts = {}) {
  const { router: fakeRouter, clusterManager } = makeFakeCluster(nodeId);
  return new ChannelRouter({
    cluster: { router: fakeRouter, clusterManager },
    nodeId,
    leaseStore: opts.leaseStore || makeMemoryLeaseStore(),
    claimWindowStore,
    ttlMs: 15000,
    browserUrl: `http://fake-${nodeId}:3001`,
    iceTcpAddress: `10.0.0.1:40000`,
    logger: NOOP_LOGGER,
  });
}

// ── test helpers ─────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    failed++;
  }
}

// ── tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== channel-router-stampede (InMemoryRateLimitStore injection) ===\n');

  // ── Test 1: allow up to capacity, suppress excess ──────────────────────────
  await test('1. allows ≤ MAX_INFLIGHT_CLAIMS (8) and suppresses excess', async () => {
    const store = new InMemoryRateLimitStore({
      capacity: MAX_INFLIGHT_CLAIMS,
      refillRate: MAX_INFLIGHT_CLAIMS / 10,
      maxBurstSeconds: 10,
    });
    const router = makeRouterWithStore('sfu-a', store);

    const target = 'remote-node-1';

    // Fire MAX_INFLIGHT_CLAIMS + 1 concurrent calls.
    const calls = Array.from({ length: MAX_INFLIGHT_CLAIMS + 1 }, () =>
      router._checkClaimWindow(target)
    );
    const results = await Promise.all(calls);

    const allowed = results.filter(Boolean).length;
    const suppressed = results.filter(r => !r).length;

    assert.strictEqual(allowed, MAX_INFLIGHT_CLAIMS,
      `expected ${MAX_INFLIGHT_CLAIMS} allowed, got ${allowed}`);
    assert.strictEqual(suppressed, 1,
      `expected 1 suppressed, got ${suppressed}`);
  });

  // ── Test 2: exhausted bucket → further calls blocked ──────────────────────
  await test('2. bucket exhaustion: once capacity spent, subsequent calls blocked', async () => {
    const store = new InMemoryRateLimitStore({
      capacity: MAX_INFLIGHT_CLAIMS,
      refillRate: MAX_INFLIGHT_CLAIMS / 10,
      maxBurstSeconds: 10,
    });
    const router = makeRouterWithStore('sfu-b', store);
    const target = 'remote-node-2';

    // Drain the bucket.
    for (let i = 0; i < MAX_INFLIGHT_CLAIMS; i++) {
      const allowed = await router._checkClaimWindow(target);
      assert.strictEqual(allowed, true, `call ${i + 1} should be allowed`);
    }

    // Next call must be blocked.
    const blocked = await router._checkClaimWindow(target);
    assert.strictEqual(blocked, false, 'call after capacity exhausted must return false');
  });

  // ── Test 3: shared store across routers (cross-pod simulation) ─────────────
  await test('3. shared store: 9 concurrent calls across 3 routers, 8 allowed, 1 suppressed', async () => {
    const store = new InMemoryRateLimitStore({
      capacity: MAX_INFLIGHT_CLAIMS,
      refillRate: MAX_INFLIGHT_CLAIMS / 10,
      maxBurstSeconds: 10,
    });
    const routers = ['sfu-c1', 'sfu-c2', 'sfu-c3'].map(id => makeRouterWithStore(id, store));
    const target = 'remote-node-3';

    // 3 calls per router × 3 routers = 9 total; bucket holds 8.
    const calls = routers.flatMap(r => [
      r._checkClaimWindow(target),
      r._checkClaimWindow(target),
      r._checkClaimWindow(target),
    ]);
    const results = await Promise.all(calls);
    const allowed = results.filter(Boolean).length;
    assert.strictEqual(allowed, MAX_INFLIGHT_CLAIMS,
      `expected ${MAX_INFLIGHT_CLAIMS} allowed across 3 routers, got ${allowed}`);
    assert.strictEqual(results.filter(r => !r).length, 1,
      'expected exactly 1 suppressed');
  });

  // ── Test 4: refill after elapsed time ─────────────────────────────────────
  await test('4. refill: tokens recover proportionally after delay (InMemoryRateLimitStore)', async () => {
    // refillRate = 8 tokens/s (fast refill so test is quick)
    const FAST_REFILL = 8;
    const store = new InMemoryRateLimitStore({
      capacity: MAX_INFLIGHT_CLAIMS,
      refillRate: FAST_REFILL,
      maxBurstSeconds: 1,
    });
    const router = makeRouterWithStore('sfu-d', store);
    const target = 'remote-node-4';

    // Drain the bucket (8 tokens).
    for (let i = 0; i < MAX_INFLIGHT_CLAIMS; i++) {
      await router._checkClaimWindow(target);
    }
    // Blocked immediately after drain.
    assert.strictEqual(await router._checkClaimWindow(target), false,
      'should be blocked right after drain');

    // Wait ~200ms: at 8 tokens/s → ~1.6 tokens refilled → at least 1 allowed.
    await new Promise(r => setTimeout(r, 200));
    const afterRefill = await router._checkClaimWindow(target);
    assert.strictEqual(afterRefill, true,
      'after ~200ms at 8 tokens/s, at least 1 token should have refilled');
  });

  // ── Test 5: fail-open on store.take() throw ────────────────────────────────
  await test('5. fail-open: returns true when store.take() throws', async () => {
    const brokenStore = {
      take() { return Promise.reject(new Error('redis connection lost')); },
    };
    const router = makeRouterWithStore('sfu-e', brokenStore);
    const result = await router._checkClaimWindow('remote-node-5');
    assert.strictEqual(result, true, 'must return true (allow) on Redis error');
  });

  // ── Test 6: null store → always allow ─────────────────────────────────────
  await test('6. null store (no redisClient): _checkClaimWindow always returns true', async () => {
    // Construct router with no claimWindowStore and no redisClient —
    // matches the test pattern in channel-router-load-aware.test.js.
    const { router: fakeRouter, clusterManager } = makeFakeCluster('sfu-f');
    const routerNoStore = new ChannelRouter({
      cluster: { router: fakeRouter, clusterManager },
      nodeId: 'sfu-f',
      leaseStore: makeMemoryLeaseStore(),
      ttlMs: 15000,
      browserUrl: 'http://fake-sfu-f:3001',
      iceTcpAddress: '10.0.0.1:40000',
      logger: NOOP_LOGGER,
      // No redisClient, no claimWindowStore → _claimWindowStore = null.
    });
    const result = await routerNoStore._checkClaimWindow('remote-node-6');
    assert.strictEqual(result, true, 'null store must return true');
  });

  // ── Test 7: null targetNodeId → always allow ──────────────────────────────
  await test('7. null targetNodeId: _checkClaimWindow returns true without contacting store', async () => {
    const callCount = { take: 0 };
    const spyStore = {
      take() { callCount.take++; return Promise.resolve({ allowed: false, remaining: 0, retryAfterMs: 1000 }); },
    };
    const router = makeRouterWithStore('sfu-g', spyStore);
    const result = await router._checkClaimWindow(null);
    assert.strictEqual(result, true, 'null targetNodeId must short-circuit to true');
    assert.strictEqual(callCount.take, 0, 'store.take() must not be called for null targetNodeId');
  });

  // ── summary ────────────────────────────────────────────────────────────────
  console.log(`\n${passed}/${passed + failed} passed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('stampede test harness crashed:', err);
  process.exit(2);
});
