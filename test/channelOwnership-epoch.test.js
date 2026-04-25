/**
 * Unit tests for the claim-epoch fencing added in TD-6.
 *
 * Mocks redis-mesh-state with an in-memory key store so we can exercise
 * INCR/GET semantics without spinning up Redis.
 */

const assert = require('assert');
const ChannelOwnership = require('../src/services/channelOwnership');

function makeMockRedis() {
  const store = new Map();
  const ttls = new Map();
  return {
    store, ttls, connected: true,
    client: {
      async incr(key) {
        const cur = Number(store.get(key) || 0) + 1;
        store.set(key, String(cur));
        return cur;
      },
      async set(key, value, opts) {
        store.set(key, value);
        if (opts && opts.EX) ttls.set(key, opts.EX);
        return 'OK';
      },
      async get(key) { return store.get(key) || null; },
      async ttl(key) { return ttls.get(key) || -1; },
      async expire(key, sec) { ttls.set(key, sec); return 1; },
      async del(key) { store.delete(key); ttls.delete(key); return 1; },
    },
  };
}

async function testClaimReturnsEpoch() {
  console.log('  claim() returns monotonically-increasing epoch');
  const redisMesh = makeMockRedis();
  const o = new ChannelOwnership({ redisMesh, nodeId: 'sfu-0', ttlSec: 60 });
  const a = await o.claim('arn:x'); assert.strictEqual(a.ok, true); assert.strictEqual(a.epoch, 1);
  const b = await o.claim('arn:x'); assert.strictEqual(b.epoch, 2);
  const c = await o.claim('arn:y'); assert.strictEqual(c.epoch, 1); // separate key
  o.stopAll();
  console.log('  [PASS]');
}

async function testCurrentEpoch() {
  console.log('  currentEpoch() reads the latest INCR result');
  const redisMesh = makeMockRedis();
  const o = new ChannelOwnership({ redisMesh, nodeId: 'sfu-0', ttlSec: 60 });
  assert.strictEqual(await o.currentEpoch('arn:none'), 0);
  await o.claim('arn:x');
  await o.claim('arn:x');
  await o.claim('arn:x');
  assert.strictEqual(await o.currentEpoch('arn:x'), 3);
  o.stopAll();
  console.log('  [PASS]');
}

async function testResolveIncludesEpoch() {
  console.log('  resolve() returns epoch alongside nodeId');
  const redisMesh = makeMockRedis();
  const o = new ChannelOwnership({ redisMesh, nodeId: 'sfu-0', ttlSec: 60 });
  await o.claim('arn:x');
  const res = await o.resolve('arn:x');
  assert.ok(res, 'resolve should return non-null');
  assert.strictEqual(res.nodeId, 'sfu-0');
  assert.strictEqual(res.epoch, 1);
  o.stopAll();
  console.log('  [PASS]');
}

async function testValidateEpochCurrent() {
  console.log('  validateEpoch() returns true for current epoch');
  const redisMesh = makeMockRedis();
  const o = new ChannelOwnership({ redisMesh, nodeId: 'sfu-0', ttlSec: 60 });
  await o.claim('arn:x');
  await o.claim('arn:x');
  assert.strictEqual(await o.validateEpoch('arn:x', 2), true);
  o.stopAll();
  console.log('  [PASS]');
}

// Pull the metric module once at module load so the prom-client registry
// is initialized exactly once (test runner re-requires would double-register).
const clusterMetrics = require('../src/observability/cluster-metrics');

async function counterValue() {
  const m = await clusterMetrics.duplicateClaimTotal.get();
  return m.values && m.values[0] ? m.values[0].value : 0;
}

async function testValidateEpochStale() {
  console.log('  validateEpoch() returns false for stale stamp + bumps metric');
  const redisMesh = makeMockRedis();
  const o = new ChannelOwnership({ redisMesh, nodeId: 'sfu-0', ttlSec: 60 });
  await o.claim('arn:stale-test');
  await o.claim('arn:stale-test'); // current = 2
  const before = await counterValue();
  assert.strictEqual(await o.validateEpoch('arn:stale-test', 1), false);
  const after = await counterValue();
  assert.strictEqual(after - before, 1);
  o.stopAll();
  console.log('  [PASS]');
}

async function testValidateEpochUnstamped() {
  console.log('  validateEpoch(null) returns false but does NOT bump metric');
  const redisMesh = makeMockRedis();
  const o = new ChannelOwnership({ redisMesh, nodeId: 'sfu-0', ttlSec: 60 });
  await o.claim('arn:unstamped-test');
  const before = await counterValue();
  assert.strictEqual(await o.validateEpoch('arn:unstamped-test', null), false);
  assert.strictEqual(await o.validateEpoch('arn:unstamped-test', 0), false);
  const after = await counterValue();
  assert.strictEqual(after, before);
  o.stopAll();
  console.log('  [PASS]');
}

async function main() {
  console.log('\nchannelOwnership claim-epoch tests (TD-6)\n');
  const tests = [
    ['claim returns epoch',                 testClaimReturnsEpoch],
    ['currentEpoch reads latest',           testCurrentEpoch],
    ['resolve includes epoch',              testResolveIncludesEpoch],
    ['validateEpoch true for current',      testValidateEpochCurrent],
    ['validateEpoch false + metric bump',   testValidateEpochStale],
    ['validateEpoch unstamped no metric',   testValidateEpochUnstamped],
  ];
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      console.log(`\n--- ${name} ---`);
      await fn();
    } catch (err) {
      console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
      failed++;
    }
  }
  console.log(`\n========================================`);
  console.log(`Results: ${tests.length - failed}/${tests.length} passed`);
  console.log(`========================================\n`);
  process.exit(failed > 0 ? 1 : 0);
}
if (require.main === module) main();
module.exports = { main };
