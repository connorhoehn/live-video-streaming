'use strict';
/**
 * Unit tests for src/api/health.js — health probe helpers and handler.
 */

const assert = require('assert');
const {
  collectWorkers,
  probeRedis,
  probeWorkers,
  createHealthHandler,
} = require('../../src/api/health');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeWorker({ pid = 1, closed = false, usageThrows = false, dumpThrows = false } = {}) {
  return {
    pid,
    closed,
    getResourceUsage: usageThrows
      ? () => { throw new Error('usage err'); }
      : async () => ({ ru_utime: 0 }),
    getDump: dumpThrows
      ? () => { throw new Error('dump err'); }
      : async () => ({ routerIds: [] }),
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
  };
  return res;
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── collectWorkers ────────────────────────────────────────────────────────────

async function main() {
  console.log('health.js — collectWorkers');

  await test('returns empty array when deps is null', () => {
    assert.deepStrictEqual(collectWorkers(null), []);
  });

  await test('collects from deps.workers array', () => {
    const w1 = makeWorker({ pid: 1 });
    const w2 = makeWorker({ pid: 2 });
    const result = collectWorkers({ workers: [w1, w2] });
    assert.strictEqual(result.length, 2);
  });

  await test('collects from deps.worker singleton', () => {
    const w = makeWorker({ pid: 3 });
    const result = collectWorkers({ worker: w });
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].pid, 3);
  });

  await test('collects from routerManager.workers', () => {
    const w = makeWorker({ pid: 4 });
    const result = collectWorkers({ routerManager: { workers: [w] } });
    assert.strictEqual(result.length, 1);
  });

  await test('deduplicates workers by pid', () => {
    const w = makeWorker({ pid: 5 });
    const result = collectWorkers({ workers: [w], worker: w });
    assert.strictEqual(result.length, 1);
  });

  // ── probeRedis ─────────────────────────────────────────────────────────────

  console.log('health.js — probeRedis');

  await test('skipped when no redisMesh configured', async () => {
    const result = await probeRedis({});
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.skipped, true);
  });

  await test('503 when redisMesh.connected === false', async () => {
    const result = await probeRedis({ redisMesh: { connected: false, client: {} } });
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason.includes('false'));
  });

  await test('ok when ping resolves', async () => {
    const redisMesh = { client: { ping: async () => 'PONG' }, connected: true };
    const result = await probeRedis({ redisMesh });
    assert.strictEqual(result.ok, true);
  });

  await test('fails when ping rejects', async () => {
    const redisMesh = { client: { ping: async () => { throw new Error('ECONNREFUSED'); } }, connected: true };
    const result = await probeRedis({ redisMesh });
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason.includes('ECONNREFUSED'));
  });

  // ── probeWorkers ───────────────────────────────────────────────────────────

  console.log('health.js — probeWorkers');

  await test('unhealthy when no workers registered', async () => {
    const result = await probeWorkers({});
    assert.strictEqual(result.healthy, false);
    assert.ok(result.reason.includes('no mediasoup workers'));
  });

  await test('unhealthy when worker is closed', async () => {
    const result = await probeWorkers({ workers: [makeWorker({ closed: true })] });
    assert.strictEqual(result.healthy, false);
    assert.ok(result.reason.includes('closed'));
  });

  await test('unhealthy when getResourceUsage throws', async () => {
    const result = await probeWorkers({ workers: [makeWorker({ usageThrows: true })] });
    assert.strictEqual(result.healthy, false);
    assert.ok(result.reason.includes('usage err'));
  });

  await test('unhealthy when getDump throws', async () => {
    const result = await probeWorkers({ workers: [makeWorker({ dumpThrows: true })] });
    assert.strictEqual(result.healthy, false);
    assert.ok(result.reason.includes('dump err'));
  });

  await test('healthy with worker count and redis skipped', async () => {
    const result = await probeWorkers({ workers: [makeWorker({ pid: 10 })] });
    assert.strictEqual(result.healthy, true);
    assert.strictEqual(result.workers, 1);
    assert.strictEqual(result.redis, 'skipped');
  });

  await test('healthy with redis ok when redisMesh configured', async () => {
    const redisMesh = { client: { ping: async () => 'PONG' }, connected: true };
    const result = await probeWorkers({ workers: [makeWorker({ pid: 11 })], redisMesh });
    assert.strictEqual(result.healthy, true);
    assert.strictEqual(result.redis, 'ok');
  });

  await test('unhealthy when redis fails even if workers pass', async () => {
    const redisMesh = { client: { ping: async () => { throw new Error('redis down'); } }, connected: true };
    const result = await probeWorkers({ workers: [makeWorker({ pid: 12 })], redisMesh });
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedDep, 'redis');
  });

  // ── createHealthHandler ────────────────────────────────────────────────────

  console.log('health.js — createHealthHandler');

  await test('200 with status=healthy when workers pass', async () => {
    const h = createHealthHandler({ workers: [makeWorker({ pid: 20 })] });
    const res = makeRes();
    await h({ nodeId: 'n1' }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.status, 'healthy');
    assert.strictEqual(res.body.nodeId, 'n1');
    assert.strictEqual(res.body.workers, 1);
  });

  await test('503 with status=unhealthy when no workers', async () => {
    const h = createHealthHandler({});
    const res = makeRes();
    await h({ nodeId: 'n1' }, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.status, 'unhealthy');
    assert.ok(res.body.reason);
  });

  await test('503 when redis is disconnected', async () => {
    const redisMesh = { connected: false, client: {} };
    const h = createHealthHandler({ workers: [makeWorker({ pid: 21 })], redisMesh });
    const res = makeRes();
    await h({ nodeId: 'n1' }, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.failedDep, 'redis');
  });

  await test('includes transportCounts when transportManager wired', async () => {
    const transportManager = {
      getProducerCount: () => 3,
      getConsumerCount: () => 7,
      getTransportCount: () => 2,
    };
    const h = createHealthHandler({ workers: [makeWorker({ pid: 22 })], transportManager });
    const res = makeRes();
    await h({ nodeId: 'n1' }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.transports, { producers: 3, consumers: 7, transports: 2 });
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
