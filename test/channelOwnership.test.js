/**
 * Test: ChannelOwnership service
 *
 * Verifies Redis-backed channel ownership with TTL, epoch fencing, and
 * auto-refresh. Tests cover claim/release lifecycle, idempotent operations,
 * epoch monotonicity, and stale-leader validation.
 */

const assert = require('assert');
const ChannelOwnership = require('../src/services/channelOwnership');

// Mock Redis client
class MockRedisClient {
  constructor() {
    this.store = new Map();
    this.ttls = new Map();
    this.connected = true;
  }

  async get(key) {
    if (!this.connected) throw new Error('Redis disconnected');
    return this.store.get(key) || null;
  }

  async set(key, value, opts = {}) {
    if (!this.connected) throw new Error('Redis disconnected');
    this.store.set(key, value);
    if (opts.EX) this.ttls.set(key, opts.EX);
    return 'OK';
  }

  async del(key) {
    if (!this.connected) throw new Error('Redis disconnected');
    this.store.delete(key);
    this.ttls.delete(key);
    return 1;
  }

  async incr(key) {
    if (!this.connected) throw new Error('Redis disconnected');
    const val = Number(this.store.get(key) || 0) + 1;
    this.store.set(key, String(val));
    return val;
  }

  async expire(key, seconds) {
    if (!this.connected) throw new Error('Redis disconnected');
    if (!this.store.has(key)) return 0;
    this.ttls.set(key, seconds);
    return 1;
  }

  async ttl(key) {
    if (!this.connected) throw new Error('Redis disconnected');
    if (!this.store.has(key)) return -2;
    return this.ttls.get(key) || -1;
  }

  reset() {
    this.store.clear();
    this.ttls.clear();
  }
}

// Test: Claim returns epoch and sets ownership
async function testBasicClaim() {
  console.log('🔍 Testing: basic claim sets ownership and returns epoch');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test1';
  const result = await co.claim(arn);

  assert.strictEqual(result.ok, true, 'claim should succeed');
  assert.strictEqual(result.epoch, 1, 'first claim should return epoch 1');

  const owner = await mockRedis.get('channel:owner:' + arn);
  assert.strictEqual(owner, 'pod-1', 'should set owner in Redis');

  const ttl = mockRedis.ttls.get('channel:owner:' + arn);
  assert.strictEqual(ttl, 60, 'should set TTL to 60 seconds');

  co.stopAll();
  console.log('✅ basic claim works');
}

// Test: Idempotent claims increment epoch each time
async function testIdempotentClaim() {
  console.log('🔍 Testing: idempotent claims increment epoch each time');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test2';

  const result1 = await co.claim(arn);
  assert.strictEqual(result1.epoch, 1, 'first claim should be epoch 1');

  const result2 = await co.claim(arn);
  assert.strictEqual(result2.epoch, 2, 'second claim should be epoch 2');

  const result3 = await co.claim(arn);
  assert.strictEqual(result3.epoch, 3, 'third claim should be epoch 3');

  co.stopAll();
  console.log('✅ idempotent claim increments epoch');
}

// Test: Release removes ownership and stops timer
async function testRelease() {
  console.log('🔍 Testing: release removes ownership and stops timer');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test3';

  await co.claim(arn);
  assert.strictEqual(co.list().length, 1, 'should have 1 active timer');

  const released = await co.release(arn);
  assert.strictEqual(released, true, 'release should succeed');

  const owner = await mockRedis.get('channel:owner:' + arn);
  assert.strictEqual(owner, null, 'owner key should be removed');

  assert.strictEqual(co.list().length, 0, 'refresh timer should be stopped');

  co.stopAll();
  console.log('✅ release works');
}

// Test: Release does not clobber new owner
async function testReleaseNoClob() {
  console.log('🔍 Testing: release does not clobber if new owner claimed');

  const mockRedis = new MockRedisClient();
  const co1 = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });
  const co2 = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-2',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test4';

  await co1.claim(arn);
  // Simulate pod-2 claiming after pod-1
  await co2.claim(arn);

  const owner = await mockRedis.get('channel:owner:' + arn);
  assert.strictEqual(owner, 'pod-2', 'pod-2 should be owner');

  // pod-1 releases, should not delete pod-2's claim
  await co1.release(arn);

  const ownerAfter = await mockRedis.get('channel:owner:' + arn);
  assert.strictEqual(ownerAfter, 'pod-2', 'pod-2 should still be owner');

  co1.stopAll();
  co2.stopAll();
  console.log('✅ release does not clobber new owner');
}

// Test: Resolve returns owner, expires, and epoch
async function testResolve() {
  console.log('🔍 Testing: resolve returns owner, expires, and epoch');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test5';

  await co.claim(arn);

  const info = await co.resolve(arn);
  assert.strictEqual(info.nodeId, 'pod-1', 'should return correct nodeId');
  assert.strictEqual(info.epoch, 1, 'should return epoch 1');
  assert.ok(info.expires > Date.now(), 'expires should be in the future');

  co.stopAll();
  console.log('✅ resolve works');
}

// Test: Resolve returns null for unclaimed ARN
async function testResolveUnclaimed() {
  console.log('🔍 Testing: resolve returns null for unclaimed ARN');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test6';

  const info = await co.resolve(arn);
  assert.strictEqual(info, null, 'should return null for unclaimed ARN');

  co.stopAll();
  console.log('✅ resolve unclaimed works');
}

// Test: currentEpoch returns 0 for never-claimed ARN
async function testCurrentEpochZero() {
  console.log('🔍 Testing: currentEpoch returns 0 for never-claimed ARN');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test7';

  const epoch = await co.currentEpoch(arn);
  assert.strictEqual(epoch, 0, 'should return 0 for never-claimed ARN');

  co.stopAll();
  console.log('✅ currentEpoch zero works');
}

// Test: currentEpoch returns monotonic value
async function testCurrentEpochMonotonic() {
  console.log('🔍 Testing: currentEpoch returns monotonic value');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test8';

  await co.claim(arn);
  let epoch = await co.currentEpoch(arn);
  assert.strictEqual(epoch, 1, 'first claim should set epoch 1');

  await co.claim(arn);
  epoch = await co.currentEpoch(arn);
  assert.strictEqual(epoch, 2, 'second claim should set epoch 2');

  co.stopAll();
  console.log('✅ currentEpoch monotonic works');
}

// Test: validateEpoch accepts current epoch
async function testValidateEpochCurrent() {
  console.log('🔍 Testing: validateEpoch accepts current epoch');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test9';

  const { epoch } = await co.claim(arn);

  const valid = await co.validateEpoch(arn, epoch);
  assert.strictEqual(valid, true, 'current epoch should be valid');

  co.stopAll();
  console.log('✅ validateEpoch current works');
}

// Test: validateEpoch rejects stale epoch
async function testValidateEpochStale() {
  console.log('🔍 Testing: validateEpoch rejects stale epoch');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test10';

  await co.claim(arn);
  await co.claim(arn); // Epoch is now 2

  const valid = await co.validateEpoch(arn, 1);
  assert.strictEqual(valid, false, 'stale epoch should be rejected');

  co.stopAll();
  console.log('✅ validateEpoch stale works');
}

// Test: validateEpoch rejects null/invalid epoch
async function testValidateEpochInvalid() {
  console.log('🔍 Testing: validateEpoch rejects null/invalid epoch');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test11';

  await co.claim(arn);

  let valid = await co.validateEpoch(arn, null);
  assert.strictEqual(valid, false, 'null epoch should be rejected');

  valid = await co.validateEpoch(arn, 0);
  assert.strictEqual(valid, false, 'zero epoch should be rejected');

  valid = await co.validateEpoch(arn, -1);
  assert.strictEqual(valid, false, 'negative epoch should be rejected');

  co.stopAll();
  console.log('✅ validateEpoch invalid works');
}

// Test: List returns active ARNs
async function testList() {
  console.log('🔍 Testing: list returns active ARNs');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn1 = 'arn:aws:ivs:us-east-1:123:channel/test12';
  const arn2 = 'arn:aws:ivs:us-east-1:123:channel/test13';

  await co.claim(arn1);
  await co.claim(arn2);

  const list = co.list();
  assert.strictEqual(list.length, 2, 'should return 2 active ARNs');
  assert.ok(list.includes(arn1), 'should include arn1');
  assert.ok(list.includes(arn2), 'should include arn2');

  await co.release(arn1);
  const list2 = co.list();
  assert.strictEqual(list2.length, 1, 'should return 1 active ARN after release');
  assert.ok(list2.includes(arn2), 'should still include arn2');

  co.stopAll();
  console.log('✅ list works');
}

// Test: Redis disconnect handling
async function testRedisDisconnect() {
  console.log('🔍 Testing: Redis disconnect handling');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: false },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn = 'arn:aws:ivs:us-east-1:123:channel/test14';

  const result = await co.claim(arn);
  assert.strictEqual(result.ok, false, 'claim should fail when disconnected');
  assert.strictEqual(result.epoch, null, 'epoch should be null when disconnected');

  const info = await co.resolve(arn);
  assert.strictEqual(info, null, 'resolve should return null when disconnected');

  const epoch = await co.currentEpoch(arn);
  assert.strictEqual(epoch, null, 'currentEpoch should return null when disconnected');

  co.stopAll();
  console.log('✅ Redis disconnect handling works');
}

// Test: stopAll clears all timers
async function testStopAll() {
  console.log('🔍 Testing: stopAll clears all refresh timers');

  const mockRedis = new MockRedisClient();
  const co = new ChannelOwnership({
    redisMesh: { client: mockRedis, connected: true },
    nodeId: 'pod-1',
    ttlSec: 60
  });

  const arn1 = 'arn:aws:ivs:us-east-1:123:channel/test15';
  const arn2 = 'arn:aws:ivs:us-east-1:123:channel/test16';

  await co.claim(arn1);
  await co.claim(arn2);

  assert.strictEqual(co.list().length, 2, 'should have 2 active timers');

  co.stopAll();
  assert.strictEqual(co.list().length, 0, 'should have 0 active timers after stopAll');

  console.log('✅ stopAll works');
}

// Run all tests
async function runTests() {
  console.log('\n🧪 Running ChannelOwnership unit tests\n');

  try {
    await testBasicClaim();
    await testIdempotentClaim();
    await testRelease();
    await testReleaseNoClob();
    await testResolve();
    await testResolveUnclaimed();
    await testCurrentEpochZero();
    await testCurrentEpochMonotonic();
    await testValidateEpochCurrent();
    await testValidateEpochStale();
    await testValidateEpochInvalid();
    await testList();
    await testRedisDisconnect();
    await testStopAll();

    console.log('\n✅ All 14 tests passed\n');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

runTests();
