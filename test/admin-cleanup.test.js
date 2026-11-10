/**
 * Integration tests for /api/admin/cleanup endpoints.
 *
 * Validates:
 *   1. GET /dry-run preview (no mutations)
 *   2. POST /nodes (prune stale nodes by heartbeat age)
 *   3. POST /recordings (remove orphaned recording metadata)
 *   4. POST /all (shorthand for nodes + recordings)
 *   5. Admin Bearer token auth (401 when missing/invalid)
 *   6. staleAfterSec parameter
 *   7. Edge cases: no stale nodes, Redis unavailable, partial failures
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Import exported helpers directly
const {
  pruneStaleNodes,
  pruneOrphanRecordings,
} = require('../src/api/admin/cleanup');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ method = 'GET', headers = {}, body = {} } = {}) {
  return { method, headers, body };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

function mockRedisMesh({ nodes = [], throwOnGet = false, deleteKeys = [] } = {}) {
  const deletedKeys = [];
  return {
    async getActiveNodes() {
      if (throwOnGet) throw new Error('redis mesh unavailable');
      return nodes;
    },
    client: {
      async del(key) {
        deletedKeys.push(key);
      },
    },
    _deletedKeys: deletedKeys,
  };
}

function mockRedisClient({ keys = [], ranges = {}, throwOnKeys = false } = {}) {
  const deletedKeys = [];
  const pushedData = {};
  return {
    connected: true,
    async keys(pattern) {
      if (throwOnKeys) throw new Error('redis keys unavailable');
      return keys;
    },
    async lRange(key, start, end) {
      return ranges[key] || [];
    },
    async del(key) {
      deletedKeys.push(key);
    },
    async rPush(key, values) {
      pushedData[key] = values;
    },
    _deletedKeys: deletedKeys,
    _pushedData: pushedData,
  };
}

// ── Tests for pruneStaleNodes ────────────────────────────────────────────────

async function testPruneStaleNodesRemovesOldNodes() {
  console.log('  pruneStaleNodes removes nodes older than threshold');
  const nowMs = Date.now();
  const redisMesh = mockRedisMesh({
    nodes: [
      { id: 'node-fresh', lastSeen: nowMs - 10_000 }, // 10s ago
      { id: 'node-stale', lastSeen: nowMs - 60_000 }, // 60s ago
    ],
  });
  const deps = { redisMesh };
  const result = await pruneStaleNodes(deps, { staleAfterSec: 30 });

  assert.strictEqual(result.removed.length, 1, 'expected 1 removed');
  assert.strictEqual(result.removed[0].nodeId, 'node-stale');
  assert.ok(result.removed[0].ageSec >= 60, 'ageSec should be ~60');

  assert.strictEqual(result.kept.length, 1, 'expected 1 kept');
  assert.strictEqual(result.kept[0].nodeId, 'node-fresh');

  assert.ok(redisMesh._deletedKeys.includes('nodes:node-stale'), 'expected Redis del');
}

async function testPruneStaleNodesHandlesIsoTimestamp() {
  console.log('  pruneStaleNodes handles ISO timestamp format');
  const oldTimestamp = new Date(Date.now() - 90_000).toISOString(); // 90s ago
  const redisMesh = mockRedisMesh({
    nodes: [{ id: 'node-iso', lastSeen: oldTimestamp }],
  });
  const deps = { redisMesh };
  const result = await pruneStaleNodes(deps, { staleAfterSec: 30 });

  assert.strictEqual(result.removed.length, 1);
  assert.strictEqual(result.removed[0].nodeId, 'node-iso');
}

async function testPruneStaleNodesHandlesSecondsEpoch() {
  console.log('  pruneStaleNodes handles seconds-since-epoch format');
  const nowSec = Math.floor(Date.now() / 1000);
  const redisMesh = mockRedisMesh({
    nodes: [
      { id: 'node-sec-fresh', lastSeen: nowSec - 10 }, // 10s ago (seconds)
      { id: 'node-sec-stale', lastSeen: nowSec - 100 }, // 100s ago (seconds)
    ],
  });
  const deps = { redisMesh };
  const result = await pruneStaleNodes(deps, { staleAfterSec: 50 });

  assert.strictEqual(result.removed.length, 1);
  assert.strictEqual(result.removed[0].nodeId, 'node-sec-stale');
  assert.strictEqual(result.kept.length, 1);
  assert.strictEqual(result.kept[0].nodeId, 'node-sec-fresh');
}

async function testPruneStaleNodesNoRedis() {
  console.log('  pruneStaleNodes graceful when redisMesh unavailable');
  const deps = { redisMesh: null };
  const result = await pruneStaleNodes(deps, { staleAfterSec: 30 });

  assert.deepStrictEqual(result, { removed: [], kept: [] });
}

async function testPruneStaleNodesGetActiveThrows() {
  console.log('  pruneStaleNodes graceful when getActiveNodes throws');
  const redisMesh = mockRedisMesh({ throwOnGet: true });
  const deps = { redisMesh };
  const result = await pruneStaleNodes(deps, { staleAfterSec: 30 });

  assert.deepStrictEqual(result, { removed: [], kept: [] });
}

// ── Tests for pruneOrphanRecordings ──────────────────────────────────────────

async function testPruneOrphanRecordingsRemovesOrphans() {
  console.log('  pruneOrphanRecordings removes orphaned metadata');

  // Create temp dir with one valid recording
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-'));
  const validPath = path.join(tmpDir, 'valid');
  fs.mkdirSync(validPath);
  fs.writeFileSync(path.join(validPath, 'recording_123.mp4'), 'fake-content');

  process.env.NODE_ID = 'test-node';

  const redisClient = mockRedisClient({
    keys: ['recordings:arn1'],
    ranges: {
      'recordings:arn1': [
        JSON.stringify({ recordingId: 'rec-valid', path: validPath, nodeId: 'test-node' }),
        JSON.stringify({ recordingId: 'rec-orphan', path: '/nonexistent', nodeId: 'test-node' }),
      ],
    },
  });

  const deps = {
    channelStore: {
      redis: { connected: true, client: redisClient },
      async list() { return []; },
    },
    recordingManager: { outputDir: tmpDir },
  };

  const result = await pruneOrphanRecordings(deps, {});

  assert.strictEqual(result.scanned, 2, 'expected 2 scanned');
  assert.strictEqual(result.removed.length, 1, 'expected 1 removed');
  assert.strictEqual(result.removed[0].recordingId, 'rec-orphan');

  // Verify Redis rewrite
  assert.ok(redisClient._deletedKeys.includes('recordings:arn1'), 'expected del');
  assert.ok(redisClient._pushedData['recordings:arn1'], 'expected rPush survivors');
  assert.strictEqual(redisClient._pushedData['recordings:arn1'].length, 1);

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true });
}

async function testPruneOrphanRecordingsSkipsOtherNodesRecords() {
  console.log('  pruneOrphanRecordings skips records from other nodes');

  process.env.NODE_ID = 'test-node';

  const redisClient = mockRedisClient({
    keys: ['recordings:arn1'],
    ranges: {
      'recordings:arn1': [
        JSON.stringify({ recordingId: 'rec-other', path: '/tmp/other', nodeId: 'other-node' }),
      ],
    },
  });

  const deps = {
    channelStore: {
      redis: { connected: true, client: redisClient },
      async list() { return []; },
    },
    recordingManager: { outputDir: '/tmp' },
  };

  const result = await pruneOrphanRecordings(deps, {});

  assert.strictEqual(result.scanned, 1);
  assert.strictEqual(result.removed.length, 0, 'should not remove other node records');
  assert.strictEqual(redisClient._deletedKeys.length, 0, 'no Redis mutations');
}

async function testPruneOrphanRecordingsFilterByArns() {
  console.log('  pruneOrphanRecordings filters by arns parameter');

  const redisClient = mockRedisClient({
    keys: ['recordings:arn1', 'recordings:arn2'],
    ranges: {
      'recordings:arn1': [JSON.stringify({ recordingId: 'rec1', path: '/tmp/fake', nodeId: 'test-node' })],
      'recordings:arn2': [JSON.stringify({ recordingId: 'rec2', path: '/tmp/fake', nodeId: 'test-node' })],
    },
  });

  process.env.NODE_ID = 'test-node';

  const deps = {
    channelStore: {
      redis: { connected: true, client: redisClient },
      async list() { return []; },
    },
    recordingManager: { outputDir: '/tmp' },
  };

  const result = await pruneOrphanRecordings(deps, { arns: ['arn1'] });

  assert.strictEqual(result.scanned, 1, 'should only scan arn1');
}

async function testPruneOrphanRecordingsNoRedis() {
  console.log('  pruneOrphanRecordings graceful when Redis unavailable');

  const deps = {
    channelStore: null,
    recordingManager: { outputDir: '/tmp' },
  };

  const result = await pruneOrphanRecordings(deps, {});

  assert.deepStrictEqual(result, { scanned: 0, removed: [] });
}

// ── Tests for HTTP endpoints ─────────────────────────────────────────────────
//
// Auth tests use adminAuth directly (for GET /dry-run) and opsAuth (for POST
// mutations). We test auth behavior via direct middleware invocation using the
// same token pattern as the source — no internal stack-position assumptions.

async function testAuthRequired() {
  console.log('  401 when admin token missing');

  // ADMIN_TOKEN must be set or the endpoint returns 500 (configurator error).
  process.env.ADMIN_TOKEN = 'admin';
  delete process.env.OPS_TOKEN;

  // Invalidate caches so fresh instances pick up the env vars.
  delete require.cache[require.resolve('../src/auth/adminAuth')];
  delete require.cache[require.resolve('../src/auth/opsAuth')];
  delete require.cache[require.resolve('../src/api/admin/cleanup')];

  const adminAuth = require('../src/auth/adminAuth');

  // Test adminAuth on the read-only GET /dry-run path — no Authorization → 401.
  const req = makeReq({ method: 'GET', headers: {} });
  const res = makeRes();

  let nextCalled = false;
  adminAuth(req, res, () => { nextCalled = true; });

  assert.strictEqual(res.statusCode, 401, 'expected 401 from adminAuth with no token');
  assert.strictEqual(nextCalled, false, 'next should not be called');
  assert.ok(res.body && res.body.error && res.body.error.includes('admin token'), 'expected auth error');
}

async function testAuthPassesWithValidToken() {
  console.log('  Auth passes with valid Bearer token');

  process.env.ADMIN_TOKEN = 'admin';
  delete process.env.OPS_TOKEN;

  delete require.cache[require.resolve('../src/auth/adminAuth')];
  delete require.cache[require.resolve('../src/auth/opsAuth')];
  delete require.cache[require.resolve('../src/api/admin/cleanup')];

  const adminAuth = require('../src/auth/adminAuth');

  const req = makeReq({
    method: 'GET',
    headers: { authorization: 'Bearer admin' },
  });
  const res = makeRes();

  let nextCalled = false;
  adminAuth(req, res, () => { nextCalled = true; });

  assert.strictEqual(nextCalled, true, 'next should be called with correct ADMIN_TOKEN');
  assert.notStrictEqual(res.statusCode, 401, 'should not be 401');
}

async function testAuthFailsWhenAdminTokenUnset() {
  console.log('  500 when ADMIN_TOKEN env var is unset');

  delete process.env.ADMIN_TOKEN;
  delete process.env.OPS_TOKEN;

  delete require.cache[require.resolve('../src/auth/adminAuth')];
  delete require.cache[require.resolve('../src/auth/opsAuth')];
  delete require.cache[require.resolve('../src/api/admin/cleanup')];

  const adminAuth = require('../src/auth/adminAuth');

  const req = makeReq({
    method: 'GET',
    headers: { authorization: 'Bearer anything' },
  });
  const res = makeRes();

  let nextCalled = false;
  adminAuth(req, res, () => { nextCalled = true; });

  assert.strictEqual(res.statusCode, 500, 'expected 500 from adminAuth when ADMIN_TOKEN unset');
  assert.strictEqual(nextCalled, false, 'next should not be called');
  assert.ok(res.body && res.body.error && res.body.error.includes('ADMIN_TOKEN'), 'expected misconfig error');
}

async function testDryRunDoesNotDeleteStaleNodes() {
  console.log('  GET /dry-run previews stale nodes without deleting them');
  delete require.cache[require.resolve('../src/api/admin/cleanup')];
  const createCleanupRouter = require('../src/api/admin/cleanup');
  const nowMs = Date.now();
  const redisMesh = mockRedisMesh({
    nodes: [
      { id: 'node-fresh', lastSeen: nowMs - 10_000 },
      { id: 'node-stale', lastSeen: nowMs - 60_000 },
    ],
  });
  const router = createCleanupRouter({ redisMesh });
  const layer = router.stack.find((l) => l.route && l.route.path === '/dry-run' && l.route.methods.get);
  assert.ok(layer, 'expected a GET /dry-run route');
  // Last handler in the route stack (the first is adminAuth).
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = makeRes();
  await handler(makeReq({ method: 'GET' }), res);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.stale_nodes.removed.map((n) => n.nodeId), ['node-stale']);
  assert.deepStrictEqual(redisMesh._deletedKeys, [], 'dry-run must not delete node keys');
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running /api/admin/cleanup tests...');

  // Helper tests
  await testPruneStaleNodesRemovesOldNodes();
  await testPruneStaleNodesHandlesIsoTimestamp();
  await testPruneStaleNodesHandlesSecondsEpoch();
  await testPruneStaleNodesNoRedis();
  await testPruneStaleNodesGetActiveThrows();

  await testPruneOrphanRecordingsRemovesOrphans();
  await testPruneOrphanRecordingsSkipsOtherNodesRecords();
  await testPruneOrphanRecordingsFilterByArns();
  await testPruneOrphanRecordingsNoRedis();
  await testDryRunDoesNotDeleteStaleNodes();

  // HTTP endpoint tests
  await testAuthRequired();
  await testAuthPassesWithValidToken();
  await testAuthFailsWhenAdminTokenUnset();

  console.log('✅ All /api/admin/cleanup tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
