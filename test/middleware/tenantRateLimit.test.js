/**
 * Unit tests for the per-tenant rate-limit middleware (Wave 9 Layer 2).
 *
 * All tests use an in-memory Redis stub — no real Redis required. The stub
 * implements the sorted-set subset that tenantRateLimit depends on:
 *   zRemRangeByScore, zCard, zAdd, expire — chained via multi().exec().
 */

'use strict';

const assert = require('assert');
const tenantRateLimit = require('../../src/middleware/tenantRateLimit');
const metrics = require('../../src/observability/metrics');

// ---------------------------------------------------------------------------
// Redis stub
// ---------------------------------------------------------------------------

/**
 * Build a minimal node-redis-shaped stub backed by an in-memory Map.
 * Supports: multi() chains with zRemRangeByScore, zCard, zAdd, expire, exec().
 */
function makeStubRedis({ connected = true } = {}) {
  const sets = new Map();

  function getSet(key) {
    if (!sets.has(key)) sets.set(key, []);
    return sets.get(key);
  }

  const ops = {
    zRemRangeByScore(key, min, max) {
      const arr = getSet(key);
      const minN = Number(min);
      const maxN = Number(max);
      const kept = arr.filter(e => !(e.score >= minN && e.score <= maxN));
      sets.set(key, kept);
      return arr.length - kept.length;
    },
    zCard(key) {
      return getSet(key).length;
    },
    zAdd(key, members) {
      const arr = getSet(key);
      const items = Array.isArray(members) ? members : [members];
      for (const m of items) arr.push({ score: m.score, value: m.value });
      arr.sort((a, b) => a.score - b.score);
      return items.length;
    },
    expire(key, secs) {
      // No-op — TTL not tracked in this stub (tested separately in rateLimit tests).
      void key; void secs;
      return 1;
    },
  };

  function multi() {
    const queued = [];
    const chain = {
      zRemRangeByScore: (...args) => { queued.push(() => ops.zRemRangeByScore(...args)); return chain; },
      zCard:             (...args) => { queued.push(() => ops.zCard(...args));             return chain; },
      zAdd:              (...args) => { queued.push(() => ops.zAdd(...args));              return chain; },
      expire:            (...args) => { queued.push(() => ops.expire(...args));            return chain; },
      exec: async () => queued.map(fn => fn()),
    };
    return chain;
  }

  return {
    connected,
    client: { multi },
    _sets: sets,  // exposed for assertion
  };
}

// ---------------------------------------------------------------------------
// Express helpers
// ---------------------------------------------------------------------------

function makeRes() {
  const res = { _status: null, _headers: {}, _body: null };
  res.status = (code) => { res._status = code; return res; };
  res.set    = (k, v) => { res._headers[k] = v; return res; };
  res.json   = (body) => { res._body = body; return res; };
  return res;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Read the current value of a prom-client Counter for the given label values.
 *
 * prom-client does not expose a synchronous per-label .get() on Counter
 * instances. We read from the internal hashMap (same source that powers
 * the async .collect() / getMetricsAsJSON() path) so tests can assert
 * counter increments synchronously without spawning a scrape cycle.
 *
 * @param {object} counter   - prom-client Counter instance.
 * @param {...string} values  - Label values in labelNames order.
 * @returns {number}
 */
function counterValue(counter, ...values) {
  try {
    const entry = Object.values(counter.hashMap || {}).find(e => {
      if (!e || !e.labels) return false;
      return values.every(v => Object.values(e.labels).includes(v));
    });
    return entry ? entry.value : 0;
  } catch (_) {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function testBypassWhenNoRedis() {
  console.log('  bypass when redis is null → next() called, no 429');
  const mw = tenantRateLimit({ redis: null, limit: 1, windowSec: 60, keyExtractor: () => 'tenant-A' });
  const req = {};
  const res = makeRes();
  let nextCalled = false;
  await mw(req, res, () => { nextCalled = true; });
  assert.ok(nextCalled, 'next() should be called when redis is null');
  assert.strictEqual(res._status, null, 'no 429 should be returned');
}

async function testBypassWhenRedisDisconnected() {
  console.log('  bypass when redis.connected=false → fail-open');
  const redis = makeStubRedis({ connected: false });
  const mw = tenantRateLimit({ redis, limit: 1, windowSec: 60, keyExtractor: () => 'tenant-B' });
  let nextCalled = false;
  await mw({}, makeRes(), () => { nextCalled = true; });
  assert.ok(nextCalled, 'next() should be called when redis is disconnected');
}

async function testBypassWhenNoTenantId() {
  console.log('  bypass when keyExtractor returns null → next() called');
  const redis = makeStubRedis();
  const mw = tenantRateLimit({ redis, limit: 1, windowSec: 60, keyExtractor: () => null });
  let nextCalled = false;
  await mw({}, makeRes(), () => { nextCalled = true; });
  assert.ok(nextCalled, 'next() should be called when tenantId is null');
}

async function testBypassWhenNoKeyExtractor() {
  console.log('  bypass when keyExtractor is omitted (no tenantId) → next() called');
  const redis = makeStubRedis();
  const mw = tenantRateLimit({ redis, limit: 5, windowSec: 60 }); // no keyExtractor
  let nextCalled = false;
  await mw({}, makeRes(), () => { nextCalled = true; });
  assert.ok(nextCalled, 'next() should be called when no keyExtractor is provided');
}

async function testAllowUnderLimit() {
  console.log('  allow requests under limit → next() called, allowed counter incremented');
  const redis = makeStubRedis();
  const tenantId = 'tenant-allow-test';

  // Read baseline so the test is order-independent.
  const nodeId = metrics.nodeLabel();
  const h = metrics.arnHash(tenantId);
  const before = counterValue(metrics.counters.tenantRateLimitAllowed, nodeId, h);

  const mw = tenantRateLimit({ redis, limit: 3, windowSec: 60, keyExtractor: () => tenantId });

  for (let i = 1; i <= 3; i++) {
    let nextCalled = false;
    const res = makeRes();
    await mw({}, res, () => { nextCalled = true; });
    assert.ok(nextCalled, `request ${i} should be allowed`);
    assert.strictEqual(res._status, null, `request ${i} should not produce 429`);
  }

  const after = counterValue(metrics.counters.tenantRateLimitAllowed, nodeId, h);
  assert.strictEqual(after - before, 3, 'allowed counter should increment by 3');
}

async function testBlockAtLimit() {
  console.log('  block at limit → 429 returned with Retry-After, over counter incremented');
  const redis = makeStubRedis();
  const tenantId = 'tenant-block-test';
  const nodeId = metrics.nodeLabel();
  const h = metrics.arnHash(tenantId);
  const beforeOver    = counterValue(metrics.counters.tenantRateLimitOver, nodeId, h);
  const beforeAllowed = counterValue(metrics.counters.tenantRateLimitAllowed, nodeId, h);

  const mw = tenantRateLimit({ redis, limit: 2, windowSec: 60, keyExtractor: () => tenantId });

  // Fill up the window.
  for (let i = 0; i < 2; i++) {
    await mw({}, makeRes(), () => {});
  }

  // The third request should be blocked.
  const res = makeRes();
  let nextCalled = false;
  await mw({}, res, () => { nextCalled = true; });

  assert.ok(!nextCalled, 'next() should NOT be called when over limit');
  assert.strictEqual(res._status, 429, 'status should be 429');
  assert.ok(res._headers['Retry-After'], 'Retry-After header should be set');
  assert.strictEqual(res._headers['Retry-After'], '60', 'Retry-After should equal windowSec');
  assert.ok(res._body && res._body.error === 'tenant_rate_limit_exceeded', 'error body should identify limit type');
  assert.strictEqual(res._body.tenantId, tenantId, 'error body should echo tenantId');
  assert.strictEqual(res._body.limit, 2, 'error body should echo limit');

  const afterOver    = counterValue(metrics.counters.tenantRateLimitOver, nodeId, h);
  const afterAllowed = counterValue(metrics.counters.tenantRateLimitAllowed, nodeId, h);
  assert.strictEqual(afterOver - beforeOver, 1, 'over counter should increment by 1');
  assert.strictEqual(afterAllowed - beforeAllowed, 2, 'allowed counter should increment by 2 (only the 2 that passed)');
}

async function testWindowSlides() {
  console.log('  window slides: entries older than windowSec are evicted');
  const redis = makeStubRedis();
  const tenantId = 'tenant-slide-test';

  // Pre-populate the sorted set with an entry timestamped 70s ago (outside 60s window).
  const oldScore = Date.now() - 70_000;
  redis._sets.set(`tenant-rl:${tenantId}`, [{ score: oldScore, value: `${oldScore}-old` }]);

  const mw = tenantRateLimit({ redis, limit: 1, windowSec: 60, keyExtractor: () => tenantId });

  // The stale entry should be evicted by zRemRangeByScore, so this request
  // sees count=0 and is allowed even though limit=1.
  let nextCalled = false;
  await mw({}, makeRes(), () => { nextCalled = true; });
  assert.ok(nextCalled, 'stale entry should be evicted, request should be allowed');
}

async function testPerTenantIsolation() {
  console.log('  per-tenant isolation: saturating tenant A does not block tenant B');
  const redis = makeStubRedis();
  const mwA = tenantRateLimit({ redis, limit: 1, windowSec: 60, keyExtractor: () => 'tenant-iso-A' });
  const mwB = tenantRateLimit({ redis, limit: 1, windowSec: 60, keyExtractor: () => 'tenant-iso-B' });

  // Saturate tenant A.
  await mwA({}, makeRes(), () => {});
  const resA2 = makeRes();
  let nextA = false;
  await mwA({}, resA2, () => { nextA = true; });
  assert.ok(!nextA, 'tenant A should be blocked after 1 request');
  assert.strictEqual(resA2._status, 429);

  // Tenant B has its own key — should still be allowed.
  const resB = makeRes();
  let nextB = false;
  await mwB({}, resB, () => { nextB = true; });
  assert.ok(nextB, 'tenant B should be allowed independently of tenant A');
  assert.strictEqual(resB._status, null);
}

async function testFailOpenOnRedisError() {
  console.log('  fail-open when Redis multi().exec() throws → next() called, no 429');
  const brokenRedis = {
    connected: true,
    client: {
      multi() {
        const chain = {
          zRemRangeByScore: () => chain,
          zCard:             () => chain,
          zAdd:              () => chain,
          expire:            () => chain,
          exec: async () => { throw new Error('ECONNRESET'); },
        };
        return chain;
      },
    },
  };

  const mw = tenantRateLimit({
    redis: brokenRedis,
    limit: 1,
    windowSec: 60,
    keyExtractor: () => 'tenant-broken',
  });

  let nextCalled = false;
  await mw({}, makeRes(), () => { nextCalled = true; });
  assert.ok(nextCalled, 'next() should be called on Redis error (fail-open)');
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main() {
  console.log('tenantRateLimit unit tests\n');
  const tests = [
    testBypassWhenNoRedis,
    testBypassWhenRedisDisconnected,
    testBypassWhenNoTenantId,
    testBypassWhenNoKeyExtractor,
    testAllowUnderLimit,
    testBlockAtLimit,
    testWindowSlides,
    testPerTenantIsolation,
    testFailOpenOnRedisError,
  ];

  let passed = 0;
  let failed = 0;
  for (const test of tests) {
    try {
      await test();
      passed++;
    } catch (err) {
      console.error(`  FAIL ${test.name}: ${err.message}`);
      console.error(err.stack);
      failed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  process.exit(0);
}

if (require.main === module) main();
