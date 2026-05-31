/**
 * Regression guard for RecordingGc cloud-segment deletion (task H).
 *
 * Before this fix: RecordingGc._deleteFiles only deleted record.path (the
 * local segDir). When destination was 's3', the Redis entry was deleted at
 * TTL but the S3 objects stayed forever — orphaned forever.
 *
 * After this fix: RecordingManager snapshots a `_storage` block onto each
 * record at write-time. RecordingGc dispatches on `record._storage.destination`:
 *   - 's3' → reconstruct an S3Backend (creds from env) and delete each segment.key
 *   - 'local' (or absent) → existing local-file path
 *
 * Credentials are NEVER stored in the snapshot; the backend reads them from
 * AWS_/GCS_/AZURE_-prefixed env vars at construction time.
 *
 * Run with: node test/recording-gc-cloud.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const RecordingGc = require('../src/workers/recording-gc');

function makeMockRedis() {
  const lists = new Map();
  const kvs = new Map();
  const client = {
    async get(key) { return kvs.has(key) ? kvs.get(key) : null; },
    async set(key, value, opts) {
      if (opts && opts.NX && kvs.has(key)) return null;
      kvs.set(key, value);
      return 'OK';
    },
    async expire() { return 1; },
    async del(key) {
      const a = kvs.delete(key);
      const b = lists.delete(key);
      return (a || b) ? 1 : 0;
    },
    async scan(_cursor, opts) {
      const pattern = opts && opts.MATCH ? opts.MATCH : '*';
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      const keys = [...lists.keys()].filter((k) => k.startsWith(prefix));
      return { cursor: '0', keys };
    },
    async lRange(key) { return [...(lists.get(key) || [])]; },
    async rPush(key, items) {
      const arr = lists.get(key) || [];
      arr.push(...(Array.isArray(items) ? items : [items]));
      lists.set(key, arr);
      return arr.length;
    },
    _lists: lists,
  };
  return { connected: true, client };
}

function makeMockFs() {
  const dirs = new Set();
  return {
    existsSync(p) { return dirs.has(p); },
    rmSync(p) { dirs.delete(p); },
    _add(p) { dirs.add(p); },
    _list() { return [...dirs]; },
  };
}

// Captures every backend.delete(key) call. Configurable to throw on Nth call.
function makeMockBackendFactory({ failNthDelete = null } = {}) {
  const constructed = [];
  const deletedKeys = [];
  let callCount = 0;
  const factory = (cfg) => {
    constructed.push(cfg);
    return {
      async delete(key) {
        callCount += 1;
        if (failNthDelete !== null && callCount === failNthDelete) {
          throw new Error('simulated S3 delete failure');
        }
        deletedKeys.push(key);
      },
    };
  };
  factory._constructed = constructed;
  factory._deletedKeys = deletedKeys;
  return factory;
}

const ROOT = '/tmp/recordings';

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

async function testS3SegmentsDeletedAtTtl() {
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const backendFactory = makeMockBackendFactory();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh,
    outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    nodeId: 'test',
    fsImpl: fs,
    now: () => fixed,
    backendFactory,
  });

  const arn = 'arn:s3-test';
  const segDir = path.join(ROOT, 'r-s3-1');
  fs._add(segDir);
  const record = {
    recordingId: 'r-s3-1',
    endedAt: '2024-04-01T00:00:00.000Z',  // 2 months ago, past TTL
    destination: 's3',
    segments: [
      { key: 'recordings/r-s3-1/seg-0.mp4', url: 's3://bucket/...', size: 100 },
      { key: 'recordings/r-s3-1/seg-1.mp4', url: 's3://bucket/...', size: 150 },
      { key: 'recordings/r-s3-1/seg-2.mp4', url: 's3://bucket/...', size: 200 },
    ],
    path: segDir,
    _storage: {
      destination: 's3',
      s3: { bucket: 'my-recordings', region: 'us-east-1', endpoint: null, prefix: null },
    },
  };
  mesh.client._lists.set(`recordings:${arn}`, [JSON.stringify(record)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 1, 'record deleted from sweep stats');
  assert.deepStrictEqual(
    backendFactory._deletedKeys.sort(),
    record.segments.map(s => s.key).sort(),
    'every S3 segment key must be deleted'
  );
  assert.strictEqual(backendFactory._constructed.length, 1, 'one backend constructed for the record');
  assert.strictEqual(backendFactory._constructed[0].s3.bucket, 'my-recordings');
  assert.ok(!fs._list().includes(segDir), 'local staging dir also cleaned');
  assert.strictEqual((mesh.client._lists.get(`recordings:${arn}`) || []).length, 0, 'Redis entry removed');
}

async function testLocalRecordingsUnchanged() {
  // Back-compat: records WITHOUT `_storage` should behave exactly as before
  // (local-file delete only, no backend constructed).
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const backendFactory = makeMockBackendFactory();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    nodeId: 'test', fsImpl: fs, now: () => fixed, backendFactory,
  });

  const arn = 'arn:local-test';
  const segDir = path.join(ROOT, 'r-local-1');
  fs._add(segDir);
  const record = {
    recordingId: 'r-local-1',
    endedAt: '2024-04-01T00:00:00.000Z',
    destination: 'local',
    path: segDir,
    // intentionally no _storage — legacy record
  };
  mesh.client._lists.set(`recordings:${arn}`, [JSON.stringify(record)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 1);
  assert.strictEqual(backendFactory._constructed.length, 0, 'no backend constructed for legacy/local record');
  assert.ok(!fs._list().includes(segDir));
}

async function testLocalSnapshotUsesLocalPath() {
  // `_storage.destination === 'local'` snapshot is the new shape too, but
  // still routes through the local-file path (no backend needed).
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const backendFactory = makeMockBackendFactory();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    nodeId: 'test', fsImpl: fs, now: () => fixed, backendFactory,
  });

  const arn = 'arn:local-snap';
  const segDir = path.join(ROOT, 'r-localsnap-1');
  fs._add(segDir);
  const record = {
    recordingId: 'r-localsnap-1',
    endedAt: '2024-04-01T00:00:00.000Z',
    destination: 'local',
    segments: [],
    path: segDir,
    _storage: { destination: 'local', outputDir: ROOT },
  };
  mesh.client._lists.set(`recordings:${arn}`, [JSON.stringify(record)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 1);
  assert.strictEqual(backendFactory._constructed.length, 0, 'local snapshot path must NOT construct a backend');
}

async function testCloudDeleteFailureRetainsEntry() {
  // If S3.delete fails for any segment, the Redis entry must be retained so
  // the next tick retries. Dropping the entry would leak the remaining
  // segments as orphans forever.
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const backendFactory = makeMockBackendFactory({ failNthDelete: 2 });
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    nodeId: 'test', fsImpl: fs, now: () => fixed, backendFactory,
  });

  const arn = 'arn:s3-flaky';
  const record = {
    recordingId: 'r-flaky',
    endedAt: '2024-04-01T00:00:00.000Z',
    destination: 's3',
    segments: [
      { key: 'recordings/r-flaky/seg-0.mp4', url: 's3://b/k0', size: 1 },
      { key: 'recordings/r-flaky/seg-1.mp4', url: 's3://b/k1', size: 1 },
    ],
    path: path.join(ROOT, 'r-flaky'),
    _storage: { destination: 's3', s3: { bucket: 'b', region: 'us-east-1' } },
  };
  mesh.client._lists.set(`recordings:${arn}`, [JSON.stringify(record)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 0, 'failure must NOT count as deleted');
  assert.strictEqual(delta.errors, 1, 'error must be counted');
  const survived = mesh.client._lists.get(`recordings:${arn}`);
  assert.ok(survived && survived.length === 1, 'Redis entry retained for retry');
}

async function testCloudDeleteRejectsMissingBucket() {
  // Defensive: an _storage block missing bucket is malformed — refuse rather
  // than silently no-op (which would let the entry get GC'd from Redis while
  // its S3 objects stay forever).
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const backendFactory = makeMockBackendFactory();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    nodeId: 'test', fsImpl: fs, now: () => fixed, backendFactory,
  });

  const arn = 'arn:s3-broken';
  const record = {
    recordingId: 'r-broken',
    endedAt: '2024-04-01T00:00:00.000Z',
    destination: 's3',
    segments: [{ key: 'x', url: 'x', size: 1 }],
    path: path.join(ROOT, 'r-broken'),
    _storage: { destination: 's3', s3: { bucket: null, region: 'us-east-1' } },
  };
  mesh.client._lists.set(`recordings:${arn}`, [JSON.stringify(record)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.errors, 1);
  assert.strictEqual(backendFactory._constructed.length, 0, 'no backend should be constructed for missing-bucket snapshot');
}

async function testBackendFactoryThrowOnConstruct() {
  // e.g. @aws-sdk/client-s3 not installed on this pod — backend construct
  // throws. Must NOT swallow; must NOT drop entry.
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const factory = () => { throw new Error('@aws-sdk/client-s3 not installed'); };
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    nodeId: 'test', fsImpl: fs, now: () => fixed, backendFactory: factory,
  });

  const arn = 'arn:s3-nosdk';
  const record = {
    recordingId: 'r-nosdk',
    endedAt: '2024-04-01T00:00:00.000Z',
    destination: 's3',
    segments: [{ key: 'x', url: 'x', size: 1 }],
    path: path.join(ROOT, 'r-nosdk'),
    _storage: { destination: 's3', s3: { bucket: 'b', region: 'us-east-1' } },
  };
  mesh.client._lists.set(`recordings:${arn}`, [JSON.stringify(record)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.errors, 1);
  // entry survives
  assert.strictEqual((mesh.client._lists.get(`recordings:${arn}`) || []).length, 1);
}

async function main() {
  console.log('\n=== RecordingGc cloud-storage deletion ===');
  const cases = [
    ['S3 segments deleted at TTL via backend.delete(key)', testS3SegmentsDeletedAtTtl],
    ['legacy local records still work (back-compat)', testLocalRecordingsUnchanged],
    ['local _storage snapshot does NOT construct a backend', testLocalSnapshotUsesLocalPath],
    ['partial S3-delete failure retains Redis entry', testCloudDeleteFailureRetainsEntry],
    ['malformed _storage (missing bucket) is rejected, not silent', testCloudDeleteRejectsMissingBucket],
    ['backend construct throw retains entry', testBackendFactoryThrowOnConstruct],
  ];
  const results = [];
  for (const [name, fn] of cases) {
    results.push(await runTest(name, fn));
  }
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
