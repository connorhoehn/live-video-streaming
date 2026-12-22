/**
 * Test: QuotaEnforcer service (hub#798)
 *
 * Verifies concurrent stream and viewer limit enforcement with Redis counters.
 * Tests cover happy paths, Redis failures (fail-open), negative counter protection,
 * and account-specific quota overrides.
 */

const assert = require('assert');
const QuotaEnforcer = require('../src/services/quotaEnforcer');

// Mock Redis client
// Includes an eval() implementation that runs the three Lua scripts QuotaEnforcer
// ships (INCR_WITH_TTL, DECR_WITH_FLOOR, CHECK_INCR_WITH_TTL) as plain JS so
// the test can run without a real Redis server.  The scripts are matched by
// content-hash prefix rather than the full body to stay resilient to whitespace
// changes.  Any unknown script throws so new scripts don't silently no-op.
function mockRedis({ connected = true, initialData = {} } = {}) {
  const data = { ...initialData };

  // Minimal Lua-script emulation for the three scripts used by QuotaEnforcer.
  // We identify scripts by their first REDIS command token.
  function evalScript(script, keys, args) {
    const s = script.replace(/\s+/g, ' ').trim();
    if (s.startsWith("local v = redis.call('INCR'") && s.includes("redis.call('EXPIRE'") && !s.includes('tonumber(ARGV[1])')) {
      // INCR_WITH_TTL_LUA — incr + expire, returns new value
      const key = keys[0];
      const current = parseInt(data[key], 10) || 0;
      const newVal = current + 1;
      data[key] = String(newVal);
      return newVal;
    }
    if (s.startsWith("local v = redis.call('DECR'")) {
      // DECR_WITH_FLOOR_LUA — decr with floor 0
      const key = keys[0];
      const current = parseInt(data[key], 10) || 0;
      const newVal = current - 1;
      if (newVal < 0) {
        data[key] = '0';
        return 0;
      }
      data[key] = String(newVal);
      return newVal;
    }
    if (s.startsWith("local v = redis.call('INCR'") && s.includes('tonumber(ARGV[1])')) {
      // CHECK_INCR_WITH_TTL_LUA — atomic check-and-incr with rollback
      const key = keys[0];
      const limit = parseInt(args[0], 10);
      const current = parseInt(data[key], 10) || 0;
      const newVal = current + 1;
      if (newVal > limit) {
        // roll back — key unchanged
        return -1;
      }
      data[key] = String(newVal);
      return newVal;
    }
    if (script === QuotaEnforcer._scripts.VIEWER_COUNT_LUA) {
      // No viewer entries in this mock: only the plain counter (keys[1]).
      return Math.max(0, parseInt(data[keys[1]], 10) || 0);
    }
    throw new Error(`mockRedis: unknown Lua script: ${s.slice(0, 60)}`);
  }

  return {
    connected,
    client: {
      async get(key) {
        return data[key] || null;
      },
      async set(key, value) {
        data[key] = String(value);
        return 'OK';
      },
      async incr(key) {
        const current = parseInt(data[key], 10) || 0;
        const newVal = current + 1;
        data[key] = String(newVal);
        return newVal;
      },
      async decr(key) {
        const current = parseInt(data[key], 10) || 0;
        const newVal = current - 1;
        data[key] = String(newVal);
        return newVal;
      },
      async keys(pattern) {
        return Object.keys(data).filter(k => {
          // Simple glob match for 'quota:viewers:*'
          if (pattern.endsWith('*')) {
            const prefix = pattern.slice(0, -1);
            return k.startsWith(prefix);
          }
          return k === pattern;
        });
      },
      // node-redis v5 signature: eval(script, { keys, arguments })
      async eval(script, opts) {
        const keys = opts && opts.keys ? opts.keys : [];
        const args = opts && opts.arguments ? opts.arguments : [];
        return evalScript(script, keys, args);
      },
    }
  };
}

// Test: Concurrent stream enforcement
async function testConcurrentStreamLimit() {
  console.log('🔍 Testing: concurrent stream limit enforcement');

  const redis = mockRedis({ initialData: { 'quota:streams:default': '49' } });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // At limit-1: should allow
  let result = await enforcer.checkConcurrentStreams('default');
  assert.strictEqual(result.allowed, true, 'below limit should allow');
  assert.strictEqual(result.current, 49);
  assert.strictEqual(result.limit, 50);

  // Increment to limit
  await enforcer.incrementStreams('default');

  // At limit: should deny
  result = await enforcer.checkConcurrentStreams('default');
  assert.strictEqual(result.allowed, false, 'at limit should deny');
  assert.strictEqual(result.current, 50);

  // Decrement
  await enforcer.decrementStreams('default');

  // Below limit again: should allow
  result = await enforcer.checkConcurrentStreams('default');
  assert.strictEqual(result.allowed, true, 'after decrement should allow');
  assert.strictEqual(result.current, 49);

  console.log('✅ concurrent stream limit works');
}

// Test: Negative counter protection
async function testNegativeCounterProtection() {
  console.log('🔍 Testing: negative counter protection for streams');

  const redis = mockRedis({ initialData: { 'quota:streams:default': '0' } });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Decrement from 0
  const count = await enforcer.decrementStreams('default');
  assert.strictEqual(count, 0, 'counter should not go negative');

  // Verify Redis was corrected
  const stored = await redis.client.get('quota:streams:default');
  assert.strictEqual(stored, '0', 'Redis should be corrected to 0');

  console.log('✅ negative counter protection works');
}

// Test: Account-specific quota overrides
async function testAccountOverrides() {
  console.log('🔍 Testing: account-specific quota overrides');

  const redis = mockRedis({
    initialData: {
      'quota:streams:premium': '99',
      'quota:streams:default': '99'
    }
  });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Set premium account override
  enforcer.setAccountQuota('premium', { MAX_CONCURRENT_STREAMS: 100 });

  // At 99/100 for premium: should allow
  let result = await enforcer.checkConcurrentStreams('premium');
  assert.strictEqual(result.allowed, true, 'premium account below custom limit should allow');
  assert.strictEqual(result.limit, 100);

  // Default account at 99/50: should deny
  result = await enforcer.checkConcurrentStreams('default');
  assert.strictEqual(result.allowed, false, 'default account over limit should deny');
  assert.strictEqual(result.limit, 50);

  console.log('✅ account overrides work');
}

// Test: Redis unavailable (fail-open)
async function testRedisUnavailable() {
  console.log('🔍 Testing: Redis unavailable (fail-open behavior)');

  const redis = mockRedis({ connected: false });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Check should allow when Redis down
  const result = await enforcer.checkConcurrentStreams('default');
  assert.strictEqual(result.allowed, true, 'should fail open when Redis unavailable');

  // Increment/decrement should not throw
  const incCount = await enforcer.incrementStreams('default');
  assert.strictEqual(incCount, 0, 'increment should return 0 when Redis down');

  const decCount = await enforcer.decrementStreams('default');
  assert.strictEqual(decCount, 0, 'decrement should return 0 when Redis down');

  console.log('✅ fail-open behavior works');
}

// Test: Viewer limit per channel
async function testViewerLimit() {
  console.log('🔍 Testing: viewer limit per channel');

  const redis = mockRedis({ initialData: { 'quota:viewers:arn:test:channel:1': '9999' } });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  const arn = 'arn:test:channel:1';

  // At limit-1: should allow
  let result = await enforcer.checkViewerLimit(arn, 'default');
  assert.strictEqual(result.allowed, true, 'below limit should allow');
  assert.strictEqual(result.current, 9999);
  assert.strictEqual(result.limit, 10000);

  // Increment to limit
  await enforcer.incrementViewers(arn);

  // At limit: should deny
  result = await enforcer.checkViewerLimit(arn, 'default');
  assert.strictEqual(result.allowed, false, 'at limit should deny');
  assert.strictEqual(result.current, 10000);

  // Decrement
  await enforcer.decrementViewers(arn);

  // Below limit again: should allow
  result = await enforcer.checkViewerLimit(arn, 'default');
  assert.strictEqual(result.allowed, true, 'after decrement should allow');
  assert.strictEqual(result.current, 9999);

  console.log('✅ viewer limit per channel works');
}

// Test: Viewer negative counter protection
async function testViewerNegativeProtection() {
  console.log('🔍 Testing: negative counter protection for viewers');

  const redis = mockRedis({ initialData: { 'quota:viewers:arn:test:channel:2': '0' } });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  const arn = 'arn:test:channel:2';

  // Decrement from 0
  const count = await enforcer.decrementViewers(arn);
  assert.strictEqual(count, 0, 'viewer counter should not go negative');

  // Verify Redis was corrected
  const stored = await redis.client.get('quota:viewers:arn:test:channel:2');
  assert.strictEqual(stored, '0', 'Redis should be corrected to 0');

  console.log('✅ viewer negative protection works');
}

// Test: getUsage aggregation
async function testGetUsage() {
  console.log('🔍 Testing: usage aggregation across channels');

  const redis = mockRedis({
    initialData: {
      'quota:streams:default': '15',
      'quota:viewers:arn:ch1': '500',
      'quota:viewers:arn:ch2': '1200'
    }
  });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  const usage = await enforcer.getUsage('default');

  assert.strictEqual(usage.account, 'default');
  assert.strictEqual(usage.streams.current, 15);
  assert.strictEqual(usage.streams.limit, 50);
  assert.strictEqual(usage.viewers.limit, 10000);
  assert.strictEqual(usage.viewers.perChannel['arn:ch1'], 500);
  assert.strictEqual(usage.viewers.perChannel['arn:ch2'], 1200);

  console.log('✅ usage aggregation works');
}

// Test: Unlimited quota (limit=0)
async function testUnlimitedQuota() {
  console.log('🔍 Testing: unlimited quota (limit=0)');

  const redis = mockRedis({ initialData: { 'quota:streams:unlimited': '9999' } });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Set unlimited quota
  enforcer.setAccountQuota('unlimited', { MAX_CONCURRENT_STREAMS: 0 });

  // Even at 9999 streams, should allow
  const result = await enforcer.checkConcurrentStreams('unlimited');
  assert.strictEqual(result.allowed, true, 'limit=0 should allow unlimited');
  assert.strictEqual(result.limit, 0);

  console.log('✅ unlimited quota works');
}

// Test: Multiple independent accounts
async function testMultipleAccounts() {
  console.log('🔍 Testing: multiple independent accounts');

  const redis = mockRedis({
    initialData: {
      'quota:streams:account1': '10',
      'quota:streams:account2': '20'
    }
  });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Different accounts have independent counters
  const result1 = await enforcer.checkConcurrentStreams('account1');
  assert.strictEqual(result1.current, 10);

  const result2 = await enforcer.checkConcurrentStreams('account2');
  assert.strictEqual(result2.current, 20);

  // Increment account1 doesn't affect account2
  await enforcer.incrementStreams('account1');
  const result1After = await enforcer.checkConcurrentStreams('account1');
  const result2After = await enforcer.checkConcurrentStreams('account2');

  assert.strictEqual(result1After.current, 11);
  assert.strictEqual(result2After.current, 20);

  console.log('✅ multiple independent accounts work');
}

// Test: AccountLimitsService persistent override beats env default
async function testPersistentAccountLimitsOverride() {
  console.log('🔍 Testing: persistent AccountLimitsService override beats env default');

  // Tenant "premium" has a persistent 200-stream allowance stored in Redis,
  // whereas the env default is 50. With 60 streams active, checkConcurrentStreams
  // for "premium" must allow (60 < 200), but for "default" must deny (60 >= 50).
  const redis = mockRedis({
    initialData: {
      'quota:streams:premium': '60',
      'quota:streams:default': '60'
    }
  });

  // Inline minimal AccountLimitsService stub — matches the real getLimits()
  // contract: returns { maxConcurrentStreams?, maxViewersPerChannel? } or null.
  const accountLimits = {
    async getLimits(accountId) {
      if (accountId === 'premium') return { maxConcurrentStreams: 200, maxViewersPerChannel: 20000 };
      return null;
    }
  };

  const enforcer = new QuotaEnforcer({ redisMesh: redis, accountLimits });

  const premium = await enforcer.checkConcurrentStreams('premium');
  assert.strictEqual(premium.allowed, true, 'premium tenant should pass under persistent override');
  assert.strictEqual(premium.limit, 200, 'limit should be the persistent override value');

  const def = await enforcer.checkConcurrentStreams('default');
  assert.strictEqual(def.allowed, false, 'default tenant should be denied at 60 (env default 50)');
  assert.strictEqual(def.limit, 50);

  // And viewer override: premium gets 20000-cap on this channel too.
  const arn = 'arn:test:premium-channel';
  const viewerRedis = mockRedis({ initialData: { [`quota:viewers:${arn}`]: '15000' } });
  const viewerEnforcer = new QuotaEnforcer({ redisMesh: viewerRedis, accountLimits });
  const premiumViewers = await viewerEnforcer.checkViewerLimit(arn, 'premium');
  assert.strictEqual(premiumViewers.allowed, true, 'premium viewers below custom 20000 limit');
  assert.strictEqual(premiumViewers.limit, 20000);

  console.log('✅ persistent AccountLimitsService override works');
}

// Test: getEffectiveQuota precedence
async function testEffectiveQuotaPrecedence() {
  console.log('🔍 Testing: getEffectiveQuota override precedence');

  const redis = mockRedis();
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Default quota
  const defaultQuota = enforcer.getEffectiveQuota('default', 'MAX_CONCURRENT_STREAMS');
  assert.strictEqual(defaultQuota, 50, 'default should be 50');

  // Override for specific account
  enforcer.setAccountQuota('special', { MAX_CONCURRENT_STREAMS: 200 });
  const overrideQuota = enforcer.getEffectiveQuota('special', 'MAX_CONCURRENT_STREAMS');
  assert.strictEqual(overrideQuota, 200, 'override should take precedence');

  // Partial override (only one quota)
  enforcer.setAccountQuota('partial', { MAX_VIEWERS_PER_CHANNEL: 50000 });
  const partialStream = enforcer.getEffectiveQuota('partial', 'MAX_CONCURRENT_STREAMS');
  const partialViewer = enforcer.getEffectiveQuota('partial', 'MAX_VIEWERS_PER_CHANNEL');
  assert.strictEqual(partialStream, 50, 'unset override should fallback to default');
  assert.strictEqual(partialViewer, 50000, 'set override should apply');

  console.log('✅ effective quota precedence works');
}

async function run() {
  console.log('🧪 QuotaEnforcer Tests\n');

  try {
    await testConcurrentStreamLimit();
    await testNegativeCounterProtection();
    await testAccountOverrides();
    await testRedisUnavailable();
    await testViewerLimit();
    await testViewerNegativeProtection();
    await testGetUsage();
    await testUnlimitedQuota();
    await testMultipleAccounts();
    await testEffectiveQuotaPrecedence();
    await testPersistentAccountLimitsOverride();

    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

run();
