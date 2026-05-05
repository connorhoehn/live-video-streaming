/**
 * Unit tests for src/api/health.js
 *
 * Tests the health probe that exercises mediasoup workers and Redis coordination.
 * Critical for operator visibility — this endpoint drives K8s liveness probes and
 * the distributed-core failure detector.
 *
 * Validates:
 *   1. collectWorkers() deduplication across deps shapes
 *   2. probeRedis() edge cases (no Redis, disconnected, timeout, error)
 *   3. probeWorkers() happy path (N workers healthy, Redis ok/skipped)
 *   4. probeWorkers() failure modes (closed, timeout, no workers, Redis failure)
 *   5. createHealthHandler() caching (2s bucket behavior)
 *   6. HTTP responses (200 healthy with metrics, 503 unhealthy variants)
 *
 * hub#942
 */

const assert = require('assert');
const {
  createHealthHandler,
  probeWorkers,
  probeRedis,
  collectWorkers,
  PROBE_TIMEOUT_MS,
  CACHE_BUCKET_MS,
} = require('../src/api/health');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    setHeader(k, v) { headers[k] = v; },
    getHeader(k) { return headers[k]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
  };
  return res;
}

function makeReq({ nodeId = 'test-node-1' } = {}) {
  return { nodeId };
}

function makeWorker({ pid = 1001, closed = false, getResourceUsageResolves = true, getDumpResolves = true, resourceDelay = 0, dumpDelay = 0 } = {}) {
  const worker = { pid, closed };

  if (getResourceUsageResolves !== null) {
    worker.getResourceUsage = () => new Promise((resolve, reject) => {
      if (getResourceUsageResolves === 'timeout') return; // never resolve
      if (getResourceUsageResolves === false) {
        setTimeout(() => reject(new Error('resource usage failed')), resourceDelay);
      } else {
        setTimeout(() => resolve({ ru_utime: 100, ru_stime: 50 }), resourceDelay);
      }
    });
  }

  if (getDumpResolves !== null) {
    worker.getDump = () => new Promise((resolve, reject) => {
      if (getDumpResolves === 'timeout') return; // never resolve
      if (getDumpResolves === false) {
        setTimeout(() => reject(new Error('dump failed')), dumpDelay);
      } else {
        setTimeout(() => resolve({ id: 'worker-dump' }), dumpDelay);
      }
    });
  }

  return worker;
}

function makeRedis({ connected = true, pingResolves = true, pingDelay = 0 } = {}) {
  const client = {
    ping: () => new Promise((resolve, reject) => {
      if (pingResolves === 'timeout') return; // never resolve
      if (pingResolves === false) {
        setTimeout(() => reject(new Error('Redis connection lost')), pingDelay);
      } else {
        setTimeout(() => resolve('PONG'), pingDelay);
      }
    })
  };
  return { connected, client };
}

// ── Tests ────────────────────────────────────────────────────────────────────

const waitForAsync = () => new Promise(resolve => setImmediate(resolve));

async function run() {
  console.log('  ✓ collectWorkers returns empty array when deps is null');
  {
    const workers = collectWorkers(null);
    assert.deepStrictEqual(workers, []);
  }

  console.log('  ✓ collectWorkers returns empty array when deps has no workers');
  {
    const workers = collectWorkers({});
    assert.deepStrictEqual(workers, []);
  }

  console.log('  ✓ collectWorkers collects from deps.worker');
  {
    const worker = { pid: 1001 };
    const workers = collectWorkers({ worker });
    assert.strictEqual(workers.length, 1);
    assert.strictEqual(workers[0], worker);
  }

  console.log('  ✓ collectWorkers collects from deps.workers array');
  {
    const w1 = { pid: 1001 };
    const w2 = { pid: 1002 };
    const workers = collectWorkers({ workers: [w1, w2] });
    assert.strictEqual(workers.length, 2);
    assert.ok(workers.includes(w1));
    assert.ok(workers.includes(w2));
  }

  console.log('  ✓ collectWorkers deduplicates workers by pid');
  {
    const worker = { pid: 1001 };
    const workers = collectWorkers({
      worker,
      workers: [worker],
      routerManager: { workers: [worker] }
    });
    assert.strictEqual(workers.length, 1);
    assert.strictEqual(workers[0], worker);
  }

  console.log('  ✓ collectWorkers skips null or non-object workers');
  {
    const w1 = { pid: 1001 };
    const workers = collectWorkers({ workers: [w1, null, undefined, 'string'] });
    assert.strictEqual(workers.length, 1);
    assert.strictEqual(workers[0], w1);
  }

  console.log('  ✓ probeRedis returns ok:true, skipped:true when no redisMesh');
  {
    const result = await probeRedis({});
    assert.deepStrictEqual(result, { ok: true, skipped: true });
  }

  console.log('  ✓ probeRedis returns ok:true, skipped:true when redisMesh has no client');
  {
    const result = await probeRedis({ redisMesh: {} });
    assert.deepStrictEqual(result, { ok: true, skipped: true });
  }

  console.log('  ✓ probeRedis returns ok:false when redisMesh.connected === false');
  {
    const deps = { redisMesh: { connected: false, client: {} } };
    const result = await probeRedis(deps);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'redisMesh.connected === false');
  }

  console.log('  ✓ probeRedis returns ok:true when ping succeeds');
  {
    const deps = { redisMesh: makeRedis({ pingResolves: true }) };
    const result = await probeRedis(deps);
    assert.deepStrictEqual(result, { ok: true });
  }

  console.log('  ✓ probeRedis returns ok:false when ping rejects');
  {
    const deps = { redisMesh: makeRedis({ pingResolves: false }) };
    const result = await probeRedis(deps);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'Redis connection lost');
  }

  console.log('  ✓ probeRedis returns ok:false when ping times out');
  {
    const deps = { redisMesh: makeRedis({ pingResolves: 'timeout' }) };
    const resultPromise = probeRedis(deps);
    await new Promise(resolve => setTimeout(resolve, PROBE_TIMEOUT_MS + 50));
    const result = await resultPromise;
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason.includes('timed out'));
  }

  console.log('  ✓ probeWorkers returns unhealthy when no workers');
  {
    const result = await probeWorkers({});
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.reason, 'no mediasoup workers registered');
  }

  console.log('  ✓ probeWorkers returns unhealthy when worker is closed');
  {
    const worker = makeWorker({ closed: true });
    const result = await probeWorkers({ worker });
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedWorker, 1001);
    assert.strictEqual(result.reason, 'worker closed');
  }

  console.log('  ✓ probeWorkers returns healthy when single worker passes all probes');
  {
    const worker = makeWorker();
    const result = await probeWorkers({ worker });
    assert.strictEqual(result.healthy, true);
    assert.strictEqual(result.workers, 1);
    assert.strictEqual(result.redis, 'skipped');
  }

  console.log('  ✓ probeWorkers returns healthy when multiple workers pass');
  {
    const w1 = makeWorker({ pid: 1001 });
    const w2 = makeWorker({ pid: 1002 });
    const result = await probeWorkers({ workers: [w1, w2] });
    assert.strictEqual(result.healthy, true);
    assert.strictEqual(result.workers, 2);
  }

  console.log('  ✓ probeWorkers returns unhealthy when getResourceUsage times out');
  {
    const worker = makeWorker({ getResourceUsageResolves: 'timeout' });
    const resultPromise = probeWorkers({ worker });
    await new Promise(resolve => setTimeout(resolve, PROBE_TIMEOUT_MS + 50));
    const result = await resultPromise;
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedWorker, 1001);
    assert.ok(result.reason.includes('timed out'));
  }

  console.log('  ✓ probeWorkers returns unhealthy when getResourceUsage rejects');
  {
    const worker = makeWorker({ getResourceUsageResolves: false });
    const result = await probeWorkers({ worker });
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedWorker, 1001);
    assert.strictEqual(result.reason, 'resource usage failed');
  }

  console.log('  ✓ probeWorkers returns unhealthy when getDump times out');
  {
    const worker = makeWorker({ getDumpResolves: 'timeout' });
    const resultPromise = probeWorkers({ worker });
    await new Promise(resolve => setTimeout(resolve, PROBE_TIMEOUT_MS + 50));
    const result = await resultPromise;
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedWorker, 1001);
    assert.ok(result.reason.includes('getDump'));
    assert.ok(result.reason.includes('timed out'));
  }

  console.log('  ✓ probeWorkers returns unhealthy when getDump rejects');
  {
    const worker = makeWorker({ getDumpResolves: false });
    const result = await probeWorkers({ worker });
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedWorker, 1001);
    assert.strictEqual(result.reason, 'dump failed');
  }

  console.log('  ✓ probeWorkers skips getDump probe if worker lacks getDump method');
  {
    const worker = makeWorker({ getDumpResolves: null });
    delete worker.getDump;
    const result = await probeWorkers({ worker });
    assert.strictEqual(result.healthy, true);
  }

  console.log('  ✓ probeWorkers returns unhealthy when Redis probe fails');
  {
    const worker = makeWorker();
    const redisMesh = { connected: false, client: {} };
    const result = await probeWorkers({ worker, redisMesh });
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedDep, 'redis');
    assert.strictEqual(result.reason, 'redisMesh.connected === false');
  }

  console.log('  ✓ probeWorkers returns healthy with redis:ok when Redis probe passes');
  {
    const worker = makeWorker();
    const redisMesh = makeRedis({ pingResolves: true });
    const result = await probeWorkers({ worker, redisMesh });
    assert.strictEqual(result.healthy, true);
    assert.strictEqual(result.redis, 'ok');
  }

  console.log('  ✓ probeWorkers stops at first worker failure');
  {
    const w1 = makeWorker({ closed: true });
    const w2 = makeWorker({ pid: 1002 });
    const result = await probeWorkers({ workers: [w1, w2] });
    assert.strictEqual(result.healthy, false);
    assert.strictEqual(result.failedWorker, 1001);
  }

  console.log('  ✓ createHealthHandler returns 503 when no workers');
  {
    const handler = createHealthHandler({});
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.status, 'unhealthy');
    assert.ok(res.body.reason.includes('no mediasoup workers'));
  }

  console.log('  ✓ createHealthHandler returns 503 when worker probe fails');
  {
    const worker = makeWorker({ closed: true });
    const handler = createHealthHandler({ worker });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.status, 'unhealthy');
    assert.strictEqual(res.body.failedWorker, 1001);
    assert.strictEqual(res.body.reason, 'worker closed');
  }

  console.log('  ✓ createHealthHandler returns 503 when Redis probe fails');
  {
    const worker = makeWorker();
    const redisMesh = { connected: false, client: {} };
    const handler = createHealthHandler({ worker, redisMesh });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.status, 'unhealthy');
    assert.strictEqual(res.body.failedDep, 'redis');
  }

  console.log('  ✓ createHealthHandler returns 200 with healthy status when all probes pass');
  {
    const worker = makeWorker();
    const handler = createHealthHandler({ worker });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.status, 'healthy');
    assert.strictEqual(res.body.nodeId, 'test-node-1');
    assert.strictEqual(res.body.workers, 1);
    assert.strictEqual(res.body.redis, 'skipped');
    assert.ok(res.body.timestamp);
    assert.ok(typeof res.body.uptime === 'number');
  }

  console.log('  ✓ createHealthHandler includes system metrics in healthy response');
  {
    const worker = makeWorker();
    const handler = createHealthHandler({ worker });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.ok(typeof res.body.cpu === 'number');
    assert.ok(typeof res.body.memory === 'number');
    assert.ok(res.body.system);
    assert.strictEqual(res.body.system.platform, process.platform);
    assert.strictEqual(res.body.system.version, process.version);
    assert.strictEqual(res.body.system.pid, process.pid);
  }

  console.log('  ✓ createHealthHandler includes peerManager connection count when available');
  {
    const worker = makeWorker();
    const peerManager = { getActivePeerCount: () => 42 };
    const handler = createHealthHandler({ worker, peerManager });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.connections, 42);
  }

  console.log('  ✓ createHealthHandler includes router info when available');
  {
    const worker = makeWorker();
    const router = { id: 'router-123', closed: false };
    const handler = createHealthHandler({ worker, router });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.deepStrictEqual(res.body.router, { id: 'router-123', closed: false });
  }

  console.log('  ✓ createHealthHandler includes transport counts when transportManager available');
  {
    const worker = makeWorker();
    const transportManager = {
      getProducerCount: () => 5,
      getConsumerCount: () => 10,
      getTransportCount: () => 3
    };
    const handler = createHealthHandler({ worker, transportManager });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.deepStrictEqual(res.body.transports, {
      producers: 5,
      consumers: 10,
      transports: 3
    });
  }

  console.log('  ✓ createHealthHandler includes ffmpeg snapshot when recordingManager available');
  {
    const worker = makeWorker();
    const recordingManager = {
      ffmpegSnapshot: () => ({ active: 2, stale: 0 })
    };
    const handler = createHealthHandler({ worker, recordingManager });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.deepStrictEqual(res.body.ffmpeg, { active: 2, stale: 0 });
  }

  console.log('  ✓ createHealthHandler silently skips ffmpeg snapshot if it throws');
  {
    const worker = makeWorker();
    const recordingManager = {
      ffmpegSnapshot: () => { throw new Error('ffmpeg unavailable'); }
    };
    const handler = createHealthHandler({ worker, recordingManager });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.status, 'healthy');
    assert.strictEqual(res.body.ffmpeg, null);
  }

  console.log('  ✓ createHealthHandler returns 503 if metrics assembly throws after workers passed');
  {
    const worker = makeWorker();
    const peerManager = {
      getActivePeerCount: () => { throw new Error('metrics crashed'); }
    };
    const handler = createHealthHandler({ worker, peerManager });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.status, 'unhealthy');
    assert.strictEqual(res.body.reason, 'metrics crashed');
  }

  console.log('  ✓ createHealthHandler falls back to NODE_ID env var when req.nodeId missing');
  {
    const worker = makeWorker();
    const originalNodeId = process.env.NODE_ID;
    process.env.NODE_ID = 'env-node-123';
    const handler = createHealthHandler({ worker });
    const req = {};
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.nodeId, 'env-node-123');
    if (originalNodeId) process.env.NODE_ID = originalNodeId;
    else delete process.env.NODE_ID;
  }

  console.log('  ✓ createHealthHandler uses "unknown" nodeId when neither req.nodeId nor NODE_ID present');
  {
    const worker = makeWorker();
    const originalNodeId = process.env.NODE_ID;
    delete process.env.NODE_ID;
    const handler = createHealthHandler({ worker });
    const req = {};
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.nodeId, 'unknown');
    if (originalNodeId) process.env.NODE_ID = originalNodeId;
  }

  console.log('  ✓ createHealthHandler caches probe result for the same 2s bucket');
  {
    const worker = makeWorker();
    const handler = createHealthHandler({ worker });
    let callCount = 0;
    const originalGetResourceUsage = worker.getResourceUsage;
    worker.getResourceUsage = () => {
      callCount++;
      return originalGetResourceUsage();
    };

    const req1 = makeReq();
    const res1 = makeRes();
    await handler(req1, res1);
    assert.strictEqual(callCount, 1);

    // Same bucket (within 2s), should use cache
    const req2 = makeReq();
    const res2 = makeRes();
    await handler(req2, res2);
    assert.strictEqual(callCount, 1); // not incremented
  }

  console.log('  ✓ createHealthHandler re-probes when bucket changes');
  {
    const worker = makeWorker();
    const handler = createHealthHandler({ worker });
    let callCount = 0;
    const originalGetResourceUsage = worker.getResourceUsage;
    worker.getResourceUsage = () => {
      callCount++;
      return originalGetResourceUsage();
    };

    const req1 = makeReq();
    const res1 = makeRes();
    await handler(req1, res1);
    assert.strictEqual(callCount, 1);

    // Wait for bucket to change (2s)
    await new Promise(resolve => setTimeout(resolve, CACHE_BUCKET_MS + 100));

    const req2 = makeReq();
    const res2 = makeRes();
    await handler(req2, res2);
    assert.strictEqual(callCount, 2); // re-probed
  }

  console.log('  ✓ createHealthHandler includes cluster status when clusterAdapter available');
  {
    const worker = makeWorker();
    const clusterAdapter = {
      _started: true,
      getAliveNodes: () => [
        { id: 'sfu-0', nodeId: 'sfu-0', status: 'active' },
        { id: 'sfu-1', nodeId: 'sfu-1', status: 'active' },
        { id: 'sfu-2', nodeId: 'sfu-2', status: 'active' },
      ],
    };
    const handler = createHealthHandler({ worker, clusterAdapter });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.cluster, 'healthy');
    assert.strictEqual(res.body.peers, 2);
  }

  console.log('  ✓ createHealthHandler reports cluster degraded when single node');
  {
    const worker = makeWorker();
    const clusterAdapter = {
      _started: true,
      getAliveNodes: () => [
        { id: 'sfu-0', nodeId: 'sfu-0', status: 'active' },
      ],
    };
    const handler = createHealthHandler({ worker, clusterAdapter });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.cluster, 'degraded');
    assert.strictEqual(res.body.peers, 0);
  }

  console.log('  ✓ createHealthHandler reports cluster unavailable when adapter not started');
  {
    const worker = makeWorker();
    const clusterAdapter = { _started: false };
    const handler = createHealthHandler({ worker, clusterAdapter });
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.body.cluster, 'unavailable');
    assert.strictEqual(res.body.peers, 0);
  }

  console.log('api/health.js: passed');
}

run().then(() => {
  console.log('\n========================================');
  console.log('Results: 1/1 passed');
  console.log('========================================');
}).catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
