/**
 * ChannelStore bucket-index tests (Wave 8 Stream 8.1 — T2-1).
 *
 * Covers:
 *   - Bucket dual-write on create / delete
 *   - Bucket key format (channel:bucket:<0..63>)
 *   - _listBucket() returns same set as _listLegacy() after dual-write
 *   - Flag-gated branching: CHANNEL_STORE_USE_BUCKET=true → bucket path
 *   - Flag-gated branching: CHANNEL_STORE_USE_BUCKET=false → legacy path
 *   - Empty bucket returns []
 *   - Concurrent create/delete doesn't corrupt the bucket
 *   - Performance: _listBucket() issues O(BUCKET_COUNT) SET reads, not O(channels)
 *   - Migration safety: bucket empty + legacy non-empty → warning + legacy fallback
 *   - Delete removes ARN from bucket SET
 *   - SUNION error falls back to legacy path
 *   - fnv1a32 assigns deterministic buckets
 */

'use strict';

const assert = require('assert');

// ── Helpers ──────────────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

/**
 * Mock Redis client with support for HASH, STRING, and SET operations.
 */
function mockRedisClient() {
  const store = new Map();  // key → value (string) or Map (hash) or Set
  const ops = { sAddCalls: 0, sRemCalls: 0, sUnionCalls: 0, keysCalls: 0 };

  function getSet(key) {
    if (!store.has(key)) store.set(key, new Set());
    const v = store.get(key);
    if (!(v instanceof Set)) throw new Error(`key ${key} is not a Set`);
    return v;
  }
  function getHash(key) {
    if (!store.has(key)) store.set(key, new Map());
    const v = store.get(key);
    if (!(v instanceof Map)) throw new Error(`key ${key} is not a Hash`);
    return v;
  }

  return {
    _ops: ops,
    _store: store,

    async hSet(key, fields) {
      const hash = getHash(key);
      for (const [k, v] of Object.entries(fields)) hash.set(k, v);
    },
    async hGetAll(key) {
      if (!store.has(key)) return {};
      const v = store.get(key);
      if (!(v instanceof Map)) return {};
      const out = {};
      for (const [k, val] of v.entries()) out[k] = val;
      return out;
    },
    async set(key, value) {
      store.set(key, value);
    },
    async get(key) {
      const v = store.get(key);
      return (v == null || v instanceof Map || v instanceof Set) ? null : v;
    },
    async del(key) {
      store.delete(key);
    },
    // SET operations
    async sAdd(key, ...members) {
      ops.sAddCalls++;
      const s = getSet(key);
      const flat = members.flat();
      for (const m of flat) s.add(m);
      return flat.length;
    },
    async sRem(key, ...members) {
      ops.sRemCalls++;
      const s = getSet(key);
      const flat = members.flat();
      let removed = 0;
      for (const m of flat) { if (s.delete(m)) removed++; }
      return removed;
    },
    async sUnion(keys) {
      ops.sUnionCalls++;
      const result = new Set();
      for (const key of keys) {
        if (!store.has(key)) continue;
        const s = store.get(key);
        if (s instanceof Set) for (const m of s) result.add(m);
      }
      return [...result];
    },
    async keys(pattern) {
      ops.keysCalls++;
      const all = [];
      for (const k of store.keys()) {
        if (pattern === 'channel:*' && k.startsWith('channel:')) all.push(k);
        else if (pattern === '*') all.push(k);
      }
      return all;
    },
  };
}

function mockRedisMesh(client) {
  return { client: client || mockRedisClient(), connected: true };
}

function freshStore(opts = {}) {
  // Each test gets a fresh module load so env-var flags are re-evaluated.
  delete require.cache[require.resolve('../src/services/channelStore')];
  delete require.cache[require.resolve('../src/config/flags')];
  const ChannelStore = require('../src/services/channelStore');
  const client = opts.client || mockRedisClient();
  const store = new ChannelStore({
    redisMesh: mockRedisMesh(client),
    ingestEndpoint: 'http://local',
    playbackBase: 'http://local',
  });
  return { store, client, ChannelStore };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function testBucketWriteOnCreate() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const { store, client } = freshStore();

  const ch = await store.create({ name: 'bucket-create-test' });

  // sAdd should have been called once during create
  assert.ok(client._ops.sAddCalls >= 1, 'sAdd should be called on create');

  // The correct bucket key should contain the ARN
  delete require.cache[require.resolve('../src/services/channelStore')];
  delete require.cache[require.resolve('../src/config/flags')];
  const { bucketKey } = require('../src/services/channelStore');
  const bk = bucketKey(ch.arn);
  assert.ok(bk.startsWith('channel:bucket:'), `bucket key should start with channel:bucket:, got ${bk}`);
  const bucketSet = client._store.get(bk);
  assert.ok(bucketSet instanceof Set, 'bucket key should be a Set');
  assert.ok(bucketSet.has(ch.arn), 'bucket SET should contain the ARN after create');
}

async function testBucketKeyFormat() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  delete require.cache[require.resolve('../src/config/flags')];
  const { bucketKey, BUCKET_COUNT, BUCKET_KEY_PREFIX, fnv1a32 } = require('../src/services/channelStore');

  // Key format: channel:bucket:<0..63>
  const arn1 = 'arn:local:ivs:channel/test-1';
  const arn2 = 'arn:local:ivs:channel/test-2';
  const k1 = bucketKey(arn1);
  const k2 = bucketKey(arn2);

  assert.ok(k1.startsWith(BUCKET_KEY_PREFIX), `expected ${BUCKET_KEY_PREFIX} prefix, got ${k1}`);
  assert.ok(k2.startsWith(BUCKET_KEY_PREFIX), `expected ${BUCKET_KEY_PREFIX} prefix, got ${k2}`);

  const idx1 = parseInt(k1.replace(BUCKET_KEY_PREFIX, ''), 10);
  const idx2 = parseInt(k2.replace(BUCKET_KEY_PREFIX, ''), 10);
  assert.ok(Number.isInteger(idx1) && idx1 >= 0 && idx1 < BUCKET_COUNT,
    `bucket index ${idx1} should be in [0, ${BUCKET_COUNT})`);
  assert.ok(Number.isInteger(idx2) && idx2 >= 0 && idx2 < BUCKET_COUNT,
    `bucket index ${idx2} should be in [0, ${BUCKET_COUNT})`);

  // Deterministic: same ARN always maps to same bucket
  assert.strictEqual(bucketKey(arn1), k1, 'bucketKey should be deterministic');
  assert.strictEqual(fnv1a32(arn1), fnv1a32(arn1), 'fnv1a32 should be deterministic');

  // 64 buckets total
  assert.strictEqual(BUCKET_COUNT, 64, 'should use exactly 64 buckets');
}

async function testListBucketMatchesLegacy() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();
  const { store } = freshStore({ client });

  // Create several channels
  const arns = [];
  for (let i = 0; i < 8; i++) {
    const ch = await store.create({ name: `chan-${i}` });
    arns.push(ch.arn);
  }

  // Bucket read
  const bucketList = await store._listBucket();
  const bucketArns = bucketList.map(c => c.arn).sort();

  // Legacy read
  const legacyList = await store._listLegacy();
  const legacyArns = legacyList.map(c => c.arn).sort();

  assert.deepStrictEqual(bucketArns, legacyArns, '_listBucket should return same ARNs as _listLegacy');
  assert.strictEqual(bucketList.length, 8, 'should return all 8 channels');

  // streamKey should not appear in either result
  for (const ch of bucketList) {
    assert.strictEqual(ch.streamKey, undefined, 'bucket list should not expose streamKey');
  }
}

async function testFlagBucketTrue() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();
  const { store } = freshStore({ client });

  await store.create({ name: 'flag-test-1' });
  await store.create({ name: 'flag-test-2' });

  // Reset op counters
  client._ops.sUnionCalls = 0;
  client._ops.keysCalls = 0;

  const list = await store.list();
  assert.strictEqual(list.length, 2, 'should return 2 channels');
  assert.ok(client._ops.sUnionCalls >= 1, 'CHANNEL_STORE_USE_BUCKET=true should call sUnion');
  assert.strictEqual(client._ops.keysCalls, 0, 'CHANNEL_STORE_USE_BUCKET=true should not call KEYS');
}

async function testFlagBucketFalse() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'false';
  const client = mockRedisClient();
  const { store } = freshStore({ client });

  await store.create({ name: 'legacy-test-1' });
  await store.create({ name: 'legacy-test-2' });

  // Reset op counters
  client._ops.sUnionCalls = 0;
  client._ops.keysCalls = 0;

  const list = await store.list();
  assert.strictEqual(list.length, 2, 'should return 2 channels');
  assert.strictEqual(client._ops.sUnionCalls, 0, 'CHANNEL_STORE_USE_BUCKET=false should not call sUnion');
  assert.ok(client._ops.keysCalls >= 1, 'CHANNEL_STORE_USE_BUCKET=false should use KEYS scan');
}

async function testEmptyBucketReturnsEmpty() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const { store } = freshStore();

  const list = await store._listBucket();
  assert.deepStrictEqual(list, [], 'empty bucket index should return []');
}

async function testDeleteRemovesFromBucket() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();
  const { store } = freshStore({ client });
  delete require.cache[require.resolve('../src/services/channelStore')];
  delete require.cache[require.resolve('../src/config/flags')];
  const { bucketKey } = require('../src/services/channelStore');

  const ch = await store.create({ name: 'to-delete-bucket' });

  // Verify ARN is in bucket before delete
  const bk = bucketKey(ch.arn);
  let bucketSet = client._store.get(bk);
  assert.ok(bucketSet instanceof Set && bucketSet.has(ch.arn), 'ARN should be in bucket before delete');

  await store.delete(ch.arn);

  // sRem should have been called
  assert.ok(client._ops.sRemCalls >= 1, 'sRem should be called on delete');

  // Verify ARN is gone from bucket
  bucketSet = client._store.get(bk);
  const hasArn = bucketSet instanceof Set && bucketSet.has(ch.arn);
  assert.strictEqual(hasArn, false, 'ARN should be removed from bucket after delete');

  // list() should reflect deletion
  const list = await store._listBucket();
  const arns = list.map(c => c.arn);
  assert.ok(!arns.includes(ch.arn), 'deleted ARN should not appear in _listBucket');
}

async function testConcurrentCreateDeleteNoBucketCorruption() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();
  const { store } = freshStore({ client });

  // Create 20 channels concurrently
  const creates = Array.from({ length: 20 }, (_, i) =>
    store.create({ name: `concurrent-${i}` })
  );
  const created = await Promise.all(creates);

  // Delete the odd-indexed ones concurrently
  const deletes = created
    .filter((_, i) => i % 2 === 1)
    .map(ch => store.delete(ch.arn));
  await Promise.all(deletes);

  const expectedArns = created
    .filter((_, i) => i % 2 === 0)
    .map(c => c.arn)
    .sort();

  const list = await store._listBucket();
  const foundArns = list.map(c => c.arn).sort();

  assert.deepStrictEqual(foundArns, expectedArns,
    'concurrent create/delete should not corrupt the bucket index');
}

async function testBucketReadIsOBuckets() {
  // _listBucket should call sUnion once (O(1) round-trip) regardless of
  // the number of channels. Verify it does exactly 1 sUnion call,
  // not N calls where N is the channel count.
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();
  const { store } = freshStore({ client });

  // Create 50 channels
  for (let i = 0; i < 50; i++) {
    await store.create({ name: `perf-chan-${i}` });
  }

  // Reset counter
  client._ops.sUnionCalls = 0;

  const list = await store._listBucket();
  assert.strictEqual(list.length, 50, 'should return all 50 channels');
  // Only 1 SUNION call regardless of channel count — O(buckets), not O(channels)
  assert.strictEqual(client._ops.sUnionCalls, 1,
    '_listBucket should issue exactly 1 SUNION call regardless of channel count');
}

async function testMigrationSafetyWarningOnSkew() {
  // If bucket returns empty but legacy finds channels, should warn and fall back.
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();
  const { store } = freshStore({ client });

  // Manually populate legacy HASH path only (simulating old pod writes with no bucket dual-write)
  const arn = 'arn:local:ivs:channel/old-pod-channel';
  await client.hSet(`channel:${arn}`, {
    arn,
    name: 'old-pod-channel',
    streamKey: 'sk_test_old',
    createdAt: new Date().toISOString(),
    ingestEndpoint: 'http://local/ingest',
    playbackUrl: 'http://local/playback',
    webhookUrl: '',
    recordingConfiguration: '{}',
    thumbnailConfig: '{}',
    authorized: 'false',
    type: 'STANDARD',
  });
  // Do NOT write to the bucket SET — simulates old-pod dual-write skew

  const warnings = [];
  const origWarn = process.emitWarning.bind(process);
  // Capture warnings
  process.emitWarning = (msg, ...args) => {
    warnings.push(String(msg));
    origWarn(msg, ...args);
  };

  let list;
  try {
    list = await store._listBucket();
  } finally {
    process.emitWarning = origWarn;
  }

  // Should have fallen back to legacy path and returned the channel
  const foundArns = list.map(c => c.arn);
  assert.ok(foundArns.includes(arn), 'skew fallback should return channels from legacy path');

  // Should have emitted a skew warning
  const skewWarning = warnings.find(w => w.includes('dual-write skew'));
  assert.ok(skewWarning, 'should emit a dual-write skew warning when bucket is empty but legacy has channels');
}

async function testSunionErrorFallsBackToLegacy() {
  process.env.CHANNEL_STORE_USE_BUCKET = 'true';
  const client = mockRedisClient();

  // Override sUnion to throw
  client.sUnion = async (_keys) => { throw new Error('REDIS_ERR_TEST'); };

  const { store } = freshStore({ client });

  const ch = await store.create({ name: 'sunion-error-test' });

  const warnings = [];
  const origWarn = process.emitWarning.bind(process);
  process.emitWarning = (msg, ...args) => {
    warnings.push(String(msg));
    origWarn(msg, ...args);
  };

  let list;
  try {
    list = await store._listBucket();
  } finally {
    process.emitWarning = origWarn;
  }

  // Should have fallen back to legacy KEYS path
  const foundArns = list.map(c => c.arn);
  assert.ok(foundArns.includes(ch.arn), 'SUNION error fallback should return channels via legacy path');
  assert.ok(warnings.some(w => w.includes('SUNION failed')),
    'should emit a warning when SUNION fails');
}

async function testFnv1a32Determinism() {
  delete require.cache[require.resolve('../src/services/channelStore')];
  delete require.cache[require.resolve('../src/config/flags')];
  const { fnv1a32, BUCKET_COUNT } = require('../src/services/channelStore');

  const arn = 'arn:local:ivs:channel/determinism-test';
  const h1 = fnv1a32(arn);
  const h2 = fnv1a32(arn);
  assert.strictEqual(h1, h2, 'fnv1a32 should be deterministic for the same input');
  assert.ok(typeof h1 === 'number' && h1 >= 0, 'fnv1a32 should return a non-negative number');

  // Bucket assignment should be stable
  const b1 = h1 % BUCKET_COUNT;
  const b2 = fnv1a32(arn) % BUCKET_COUNT;
  assert.strictEqual(b1, b2, 'bucket assignment should be stable');
  assert.ok(b1 >= 0 && b1 < BUCKET_COUNT, `bucket index ${b1} should be in [0, 64)`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== ChannelStore bucket-index tests (Wave 8 Stream 8.1) ===');

  const results = [];
  results.push(await runTest('bucket dual-write on create', testBucketWriteOnCreate));
  results.push(await runTest('bucket key format (channel:bucket:<0..63>)', testBucketKeyFormat));
  results.push(await runTest('_listBucket matches _listLegacy after dual-write', testListBucketMatchesLegacy));
  results.push(await runTest('flag=true → sUnion path, no KEYS scan', testFlagBucketTrue));
  results.push(await runTest('flag=false → KEYS legacy path, no sUnion', testFlagBucketFalse));
  results.push(await runTest('empty bucket returns []', testEmptyBucketReturnsEmpty));
  results.push(await runTest('delete removes ARN from bucket SET', testDeleteRemovesFromBucket));
  results.push(await runTest('concurrent create/delete does not corrupt bucket', testConcurrentCreateDeleteNoBucketCorruption));
  results.push(await runTest('_listBucket issues O(1) SUNION call regardless of channel count', testBucketReadIsOBuckets));
  results.push(await runTest('migration safety: skew warning + legacy fallback when bucket empty', testMigrationSafetyWarningOnSkew));
  results.push(await runTest('SUNION error falls back to legacy path with warning', testSunionErrorFallsBackToLegacy));
  results.push(await runTest('fnv1a32 is deterministic and within [0, BUCKET_COUNT)', testFnv1a32Determinism));

  // Restore env
  delete process.env.CHANNEL_STORE_USE_BUCKET;

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
