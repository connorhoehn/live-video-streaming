/**
 * Unit tests for /api/health worker-liveness probe.
 *
 * Mocks workers (no real mediasoup) and asserts the handler:
 *   1. Returns 200/healthy when every worker.getResourceUsage() resolves.
 *   2. Returns 503/unhealthy when any worker.getResourceUsage() rejects.
 *   3. Returns 503/unhealthy when getResourceUsage() never settles (timeout).
 *   4. Caches the verdict for ~2s so probe bursts don't hammer workers.
 */

const assert = require('assert');
const { createHealthHandler, probeWorkers, probeRedis } = require('../src/api/health');

function mockRedisMesh({ pingError, pingHangs = false, connected = true } = {}) {
  return {
    connected,
    client: {
      ping() {
        if (pingError) return Promise.reject(pingError);
        if (pingHangs) return new Promise(() => {});
        return Promise.resolve('PONG');
      },
    },
  };
}

// ── Test doubles ─────────────────────────────────────────────────────────────

/** Fake express response that records status + body. */
function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
  };
  return res;
}

function mockWorker({
  pid,
  resolveValue,
  rejectError,
  hangForever,
  closed = false,
  // getDump-specific knobs — independent so we can exercise the layered
  // probe (worker passes getResourceUsage but deadlocks on getDump).
  dumpHangs = false,
  dumpRejects = null,
  noDump = false,
} = {}) {
  const w = {
    pid,
    closed,
    getResourceUsage() {
      if (hangForever) return new Promise(() => {});
      if (rejectError) return Promise.reject(rejectError);
      return Promise.resolve(resolveValue || { ru_utime: 1, ru_stime: 1 });
    },
  };
  if (!noDump) {
    w.getDump = function () {
      if (dumpHangs) return new Promise(() => {});
      if (dumpRejects) return Promise.reject(dumpRejects);
      return Promise.resolve({ pid, routers: [] });
    };
  }
  return w;
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testHealthyWhenAllWorkersOk() {
  console.log('  Healthy — all workers respond');
  const deps = {
    workers: [mockWorker({ pid: 101 }), mockWorker({ pid: 102 })],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'healthy');
  assert.strictEqual(res.body.workers, 2);
  console.log('  [PASS]');
}

async function testUnhealthyWhenWorkerRejects() {
  console.log('  Unhealthy — getResourceUsage() rejects → 503');
  const deps = {
    workers: [
      mockWorker({ pid: 201 }),
      mockWorker({ pid: 202, rejectError: new Error('worker died') }),
    ],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.status, 'unhealthy');
  assert.strictEqual(res.body.failedWorker, 202);
  assert.ok(/worker died/.test(res.body.reason), `reason: ${res.body.reason}`);
  console.log('  [PASS]');
}

async function testUnhealthyWhenWorkerHangs() {
  console.log('  Unhealthy — getResourceUsage() hangs → 503 via 1s timeout');
  const deps = {
    workers: [mockWorker({ pid: 301, hangForever: true })],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  const t0 = Date.now();
  await handler({}, res);
  const elapsed = Date.now() - t0;
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.status, 'unhealthy');
  assert.strictEqual(res.body.failedWorker, 301);
  assert.ok(/timed out/.test(res.body.reason), `reason: ${res.body.reason}`);
  // Allow some slack but assert we didn't wait > 2s.
  assert.ok(elapsed < 1800, `took too long: ${elapsed}ms`);
  console.log(`  [PASS] (waited ${elapsed}ms)`);
}

async function testUnhealthyWhenNoWorkers() {
  console.log('  Unhealthy — zero workers wired up → 503');
  const handler = createHealthHandler({});
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.status, 'unhealthy');
  assert.ok(/no mediasoup workers/i.test(res.body.reason));
  console.log('  [PASS]');
}

async function testUnhealthyWhenWorkerClosed() {
  console.log('  Unhealthy — worker.closed === true → 503 without probing');
  const deps = {
    workers: [mockWorker({ pid: 401, closed: true })],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.failedWorker, 401);
  console.log('  [PASS]');
}

async function testCachingWithinBucket() {
  console.log('  Caching — second call within 2s reuses the first verdict');
  let callCount = 0;
  const worker = {
    pid: 501,
    closed: false,
    getResourceUsage() {
      callCount += 1;
      return Promise.resolve({});
    },
  };
  const deps = { workers: [worker] };
  const handler = createHealthHandler(deps);

  const r1 = makeRes();
  await handler({}, r1);
  const r2 = makeRes();
  await handler({}, r2);

  assert.strictEqual(r1.statusCode, 200);
  assert.strictEqual(r2.statusCode, 200);
  // The second call within the same 2-second bucket must not re-probe.
  // (Bucket boundaries are at Date.now() / 2000 | 0; back-to-back awaited
  // calls in the same tick are virtually always in the same bucket.)
  assert.strictEqual(callCount, 1, `expected 1 probe, got ${callCount}`);
  console.log('  [PASS]');
}

async function testFailClosedOnSyncThrow() {
  console.log('  Fail-closed — getResourceUsage() throws synchronously → 503');
  const deps = {
    workers: [{
      pid: 601,
      closed: false,
      getResourceUsage() { throw new Error('exploded'); },
    }],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.failedWorker, 601);
  assert.ok(/exploded/.test(res.body.reason));
  console.log('  [PASS]');
}

async function testUnhealthyWhenDumpHangs() {
  console.log('  Unhealthy — getDump() hangs → 503 via 1s timeout');
  const deps = {
    workers: [mockWorker({ pid: 701, dumpHangs: true })],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  const t0 = Date.now();
  await handler({}, res);
  const elapsed = Date.now() - t0;
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.failedWorker, 701);
  assert.ok(/getDump.*timed out/.test(res.body.reason),
    `reason: ${res.body.reason}`);
  // 1s for getResourceUsage success + 1s timeout for getDump.
  assert.ok(elapsed < 2200, `took too long: ${elapsed}ms`);
  console.log(`  [PASS] (waited ${elapsed}ms)`);
}

async function testUnhealthyWhenDumpRejects() {
  console.log('  Unhealthy — getDump() rejects → 503');
  const deps = {
    workers: [mockWorker({
      pid: 702,
      dumpRejects: new Error('IPC closed'),
    })],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.failedWorker, 702);
  assert.ok(/IPC closed/.test(res.body.reason),
    `reason: ${res.body.reason}`);
  console.log('  [PASS]');
}

async function testHealthyWhenWorkerLacksDump() {
  console.log('  Healthy — worker without getDump method (legacy/test double)');
  const deps = {
    workers: [mockWorker({ pid: 703, noDump: true })],
  };
  const handler = createHealthHandler(deps);
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'healthy');
  console.log('  [PASS]');
}

async function testRedisProbeSkippedWhenAbsent() {
  console.log('  Healthy — no redisMesh in deps → redis probe skipped');
  const probe = await probeRedis({});
  assert.deepStrictEqual(probe, { ok: true, skipped: true });
  console.log('  [PASS]');
}

async function testRedisProbeOk() {
  console.log('  Healthy — redis ping resolves');
  const probe = await probeRedis({ redisMesh: mockRedisMesh() });
  assert.strictEqual(probe.ok, true);
  console.log('  [PASS]');
}

async function testRedisProbeRejection() {
  console.log('  Unhealthy — redis ping rejects');
  const probe = await probeRedis({ redisMesh: mockRedisMesh({ pingError: new Error('ECONNREFUSED') }) });
  assert.strictEqual(probe.ok, false);
  assert.match(probe.reason, /ECONNREFUSED/);
  console.log('  [PASS]');
}

async function testRedisProbeHang() {
  console.log('  Unhealthy — redis ping hangs and times out');
  const probe = await probeRedis({ redisMesh: mockRedisMesh({ pingHangs: true }) });
  assert.strictEqual(probe.ok, false);
  assert.match(probe.reason, /timed out/);
  console.log('  [PASS]');
}

async function testRedisProbeFailsHandler() {
  console.log('  503 — handler returns failedDep:redis when ping rejects');
  const handler = createHealthHandler({
    workers: [mockWorker({ pid: 1 })],
    redisMesh: mockRedisMesh({ pingError: new Error('boom') }),
  });
  const res = makeRes();
  await handler({}, res);
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.failedDep, 'redis');
  assert.match(res.body.reason, /boom/);
  console.log('  [PASS]');
}

async function testProbeWorkersDirect() {
  console.log('  probeWorkers() exported helper — direct call');
  const ok = await probeWorkers({ workers: [mockWorker({ pid: 1 })] });
  assert.strictEqual(ok.healthy, true);
  assert.strictEqual(ok.workers, 1);

  const bad = await probeWorkers({
    workers: [mockWorker({ pid: 2, rejectError: new Error('rip') })],
  });
  assert.strictEqual(bad.healthy, false);
  assert.strictEqual(bad.failedWorker, 2);
  console.log('  [PASS]');
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n/api/health worker-liveness tests\n');
  const tests = [
    ['Healthy when all workers ok', testHealthyWhenAllWorkersOk],
    ['Unhealthy when worker rejects', testUnhealthyWhenWorkerRejects],
    ['Unhealthy when worker hangs', testUnhealthyWhenWorkerHangs],
    ['Unhealthy when no workers', testUnhealthyWhenNoWorkers],
    ['Unhealthy when worker closed', testUnhealthyWhenWorkerClosed],
    ['Caching within bucket', testCachingWithinBucket],
    ['Fail-closed on sync throw', testFailClosedOnSyncThrow],
    ['Unhealthy when getDump hangs', testUnhealthyWhenDumpHangs],
    ['Unhealthy when getDump rejects', testUnhealthyWhenDumpRejects],
    ['Healthy when worker lacks getDump', testHealthyWhenWorkerLacksDump],
    ['probeWorkers helper', testProbeWorkersDirect],
    ['Redis probe skipped when absent', testRedisProbeSkippedWhenAbsent],
    ['Redis probe ok when ping resolves', testRedisProbeOk],
    ['Redis probe rejects', testRedisProbeRejection],
    ['Redis probe hangs', testRedisProbeHang],
    ['Handler 503s on redis failure', testRedisProbeFailsHandler],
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
