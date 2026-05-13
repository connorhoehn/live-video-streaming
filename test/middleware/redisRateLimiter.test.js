/**
 * Unit tests for RedisRateLimiter backend.
 *
 * Uses a stub Redis client that replays a per-IP sorted-set in memory so
 * the sliding-window logic + retry-after computation can be exercised
 * without a real Redis dependency.
 */

const assert = require('assert');
const { _RedisRateLimiter } = require('../../src/middleware/rateLimit');

// Build a node-redis-shaped stub backed by a Map<key, Array<{score, value}>>.
// Implements just the subset RedisRateLimiter uses: zRemRangeByScore, zCard,
// zRange, zAdd, expire — chained via multi() with .exec().
function makeStubRedis() {
  const sets = new Map();
  const ttl = new Map();

  function get(key) {
    if (!sets.has(key)) sets.set(key, []);
    return sets.get(key);
  }

  const ops = {
    zRemRangeByScore: (key, min, max) => {
      const arr = get(key);
      const minN = min === '-inf' ? -Infinity : Number(min);
      const maxN = max === '+inf' ? Infinity : Number(max);
      const kept = arr.filter(e => !(e.score >= minN && e.score <= maxN));
      sets.set(key, kept);
      return arr.length - kept.length;
    },
    zCard: (key) => get(key).length,
    zAdd: (key, members) => {
      const arr = get(key);
      const items = Array.isArray(members) ? members : [members];
      for (const m of items) arr.push({ score: m.score, value: m.value });
      arr.sort((a, b) => a.score - b.score);
      return items.length;
    },
    zRange: (key, start, stop, _opts) => {
      const arr = get(key);
      const slice = arr.slice(start, stop + 1);
      return slice.map(e => e.value);
    },
    expire: (key, secs) => { ttl.set(key, secs); return 1; },
  };

  function multi() {
    const queued = [];
    const chain = {
      zRemRangeByScore: (...args) => { queued.push(() => ops.zRemRangeByScore(...args)); return chain; },
      zCard: (...args) => { queued.push(() => ops.zCard(...args)); return chain; },
      zAdd: (...args) => { queued.push(() => ops.zAdd(...args)); return chain; },
      expire: (...args) => { queued.push(() => ops.expire(...args)); return chain; },
      exec: async () => queued.map(fn => fn()),
    };
    return chain;
  }

  return {
    multi,
    zRange: async (...args) => ops.zRange(...args),
    _sets: sets,  // exposed for assertions
    _ttl: ttl,
  };
}

async function testRedisLimiterAllowsUnderLimit() {
  console.log('🔍 Redis: allows requests under limit');
  const client = makeStubRedis();
  const limiter = new _RedisRateLimiter(client);

  for (let i = 1; i <= 5; i++) {
    const r = await limiter.check('1.2.3.4', 60000, 5, 'ratelimit:whip');
    assert.strictEqual(r.allowed, true, `request ${i} should be allowed`);
    assert.strictEqual(r.current, i);
    assert.strictEqual(r.limit, 5);
  }
  console.log('✅ allows under limit');
}

async function testRedisLimiterBlocksOverLimit() {
  console.log('🔍 Redis: blocks 6th request when limit=5');
  const client = makeStubRedis();
  const limiter = new _RedisRateLimiter(client);

  for (let i = 0; i < 5; i++) {
    await limiter.check('5.6.7.8', 60000, 5, 'ratelimit:whip');
  }
  const r = await limiter.check('5.6.7.8', 60000, 5, 'ratelimit:whip');
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.current, 5);
  assert.strictEqual(r.limit, 5);
  assert.ok(r.resetMs >= 0 && r.resetMs <= 60000, `resetMs should be in (0, 60000], got ${r.resetMs}`);
  console.log('✅ blocks over limit');
}

async function testRedisLimiterPerIpIsolation() {
  console.log('🔍 Redis: limits are isolated per IP');
  const client = makeStubRedis();
  const limiter = new _RedisRateLimiter(client);

  // Saturate IP A
  for (let i = 0; i < 3; i++) {
    await limiter.check('a.a.a.a', 60000, 3, 'ratelimit:whip');
  }
  const a = await limiter.check('a.a.a.a', 60000, 3, 'ratelimit:whip');
  assert.strictEqual(a.allowed, false);

  // IP B is still under its own limit
  const b = await limiter.check('b.b.b.b', 60000, 3, 'ratelimit:whip');
  assert.strictEqual(b.allowed, true);
  assert.strictEqual(b.current, 1);
  console.log('✅ per-IP isolation');
}

async function testRedisLimiterKeyPrefix() {
  console.log('🔍 Redis: WHIP/WHEP key prefixes are independent');
  const client = makeStubRedis();
  const limiter = new _RedisRateLimiter(client);

  // Saturate the WHIP prefix
  for (let i = 0; i < 5; i++) {
    await limiter.check('c.c.c.c', 60000, 5, 'ratelimit:whip');
  }
  const whipBlocked = await limiter.check('c.c.c.c', 60000, 5, 'ratelimit:whip');
  assert.strictEqual(whipBlocked.allowed, false);

  // WHEP prefix is a different sorted set; same IP still allowed
  const whepOk = await limiter.check('c.c.c.c', 60000, 30, 'ratelimit:whep');
  assert.strictEqual(whepOk.allowed, true);
  assert.strictEqual(whepOk.current, 1);
  console.log('✅ key prefix isolation');
}

async function testRedisLimiterTtlSet() {
  console.log('🔍 Redis: TTL is set on allowed inserts');
  const client = makeStubRedis();
  const limiter = new _RedisRateLimiter(client);

  await limiter.check('9.9.9.9', 60000, 5, 'ratelimit:whip');
  const ttl = client._ttl.get('ratelimit:whip:9.9.9.9');
  // expire(key, ceil(windowMs/1000) + 1) = 60 + 1 = 61
  assert.strictEqual(ttl, 61, `expected TTL=61, got ${ttl}`);
  console.log('✅ TTL set');
}

async function main() {
  console.log('🧪 RedisRateLimiter Unit Tests\n');
  try {
    await testRedisLimiterAllowsUnderLimit();
    await testRedisLimiterBlocksOverLimit();
    await testRedisLimiterPerIpIsolation();
    await testRedisLimiterKeyPrefix();
    await testRedisLimiterTtlSet();
    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

if (require.main === module) main();
