/**
 * Liveness / readiness probes — src/api/health.js createProbes and their
 * routes in src/handlers/api/index.js (/api/health/live, /api/health/ready,
 * /api/health).
 *
 * Matrix:
 *   liveness  fails on: no workers, a worker slot whose respawn failed,
 *             an unresponsive worker. Holds on: Redis down, draining,
 *             cluster not joined, a slot inside its respawn window.
 *   readiness fails on: every liveness failure, draining, booting, a slot
 *             respawning, cluster not joined, Redis disconnected or not
 *             answering PING.
 * Bodies carry only { status, reason }.
 *
 * Run: node --test test/api/health-probes.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');
const { describe, it } = require('node:test');
const { createProbes } = require('../../src/api/health');

function fakeWorker({ hangs = false } = {}) {
  return {
    closed: false,
    getResourceUsage: () => (hangs ? new Promise(() => {}) : Promise.resolve({})),
    getDump: () => Promise.resolve({}),
  };
}

function fakePool({ workers = [fakeWorker()], respawning = [], failed = [] } = {}) {
  const total = workers.length;
  const live = total - respawning.length - failed.length;
  return {
    workers,
    getHealth: () => ({
      total, live, respawning, failed,
      alive: total > 0 && failed.length === 0,
      allLive: total > 0 && live === total,
    }),
  };
}

function healthyDeps(overrides = {}) {
  return {
    workerPool: fakePool(),
    clusterAdapter: { _started: true },
    channelRedis: { connected: true, client: { ping: () => Promise.resolve('PONG') } },
    app: { isInitialized: true },
    ...overrides,
  };
}

function lifecycleStub(draining = false) {
  return { isDraining: () => draining };
}

async function verdicts(deps, { draining = false } = {}) {
  const p = createProbes(deps, { lifecycle: lifecycleStub(draining) });
  return { live: await p.liveness(), ready: await p.readiness() };
}

describe('probe matrix', () => {
  const cases = [
    ['healthy pod', {}, {}, { live: true, ready: true }],
    ['draining', {}, { draining: true }, { live: true, ready: 'draining' }],
    ['still booting', { app: { isInitialized: false } }, {}, { live: true, ready: 'starting' }],
    ['Redis disconnected', { channelRedis: { connected: false, client: { ping: () => Promise.resolve('PONG') } } }, {},
      { live: true, ready: 'redis_unavailable' }],
    ['Redis PING rejects', { channelRedis: { connected: true, client: { ping: () => Promise.reject(new Error('x')) } } }, {},
      { live: true, ready: 'redis_unavailable' }],
    ['no Redis wired', { channelRedis: undefined }, {}, { live: true, ready: 'redis_unavailable' }],
    ['cluster not joined', { clusterAdapter: { _started: false } }, {}, { live: true, ready: 'cluster_not_joined' }],
    ['no cluster adapter', { clusterAdapter: undefined }, {}, { live: true, ready: 'cluster_not_joined' }],
    ['worker respawning', { workerPool: fakePool({ workers: [fakeWorker(), { closed: true }], respawning: [1] }) }, {},
      { live: true, ready: 'worker_respawning' }],
    ['worker respawn failed', { workerPool: fakePool({ workers: [{ closed: true }, fakeWorker()], failed: [0] }) }, {},
      { live: 'worker_failed', ready: 'worker_failed' }],
    ['no workers', { workerPool: fakePool({ workers: [] }) }, {}, { live: 'no_workers', ready: 'no_workers' }],
    ['worker unresponsive', { workerPool: fakePool({ workers: [fakeWorker(), fakeWorker({ hangs: true })] }) }, {},
      { live: 'worker_unresponsive', ready: 'worker_unresponsive' }],
    ['legacy worker alias closed (no pool)', { workerPool: undefined, worker: { closed: true } }, {},
      { live: 'worker_failed', ready: 'worker_failed' }],
  ];

  for (const [name, overrides, opts, expected] of cases) {
    it(name, async () => {
      const v = await verdicts(healthyDeps(overrides), opts);
      for (const probe of ['live', 'ready']) {
        const want = expected[probe];
        if (want === true) {
          assert.deepStrictEqual(v[probe], { ok: true }, `${probe}: ${JSON.stringify(v[probe])}`);
        } else {
          assert.deepStrictEqual(v[probe], { ok: false, reason: want }, `${probe}: ${JSON.stringify(v[probe])}`);
        }
      }
    });
  }

  it('readiness flips to draining on the next call (flag is not cached)', async () => {
    let draining = false;
    const p = createProbes(healthyDeps(), { lifecycle: { isDraining: () => draining } });
    assert.deepStrictEqual(await p.readiness(), { ok: true });
    draining = true;
    assert.deepStrictEqual(await p.readiness(), { ok: false, reason: 'draining' });
  });

  it('readiness recovers when Redis reconnects (after the cache bucket)', async () => {
    let t = 0;
    const redis = { connected: false, client: { ping: () => Promise.resolve('PONG') } };
    const p = createProbes(healthyDeps({ channelRedis: redis }), { lifecycle: lifecycleStub(), now: () => t });
    assert.strictEqual((await p.readiness()).reason, 'redis_unavailable');
    redis.connected = true;
    t += 5000;
    assert.deepStrictEqual(await p.readiness(), { ok: true });
  });
});

describe('probe routes', () => {
  function request(port, path) {
    return new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      }).on('error', reject);
    });
  }

  async function withApi(deps, fn) {
    for (const k of Object.keys(require.cache)) {
      if (k.endsWith('/src/handlers/api/index.js')) delete require.cache[k];
    }
    const router = require('../../src/handlers/api/index')({
      channelStore: { get: async () => null, resolveByKey: async () => null },
      ...deps,
    });
    const app = express();
    app.use('/api', router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await fn(server.address().port);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  it('serves live/ready unauthenticated with status + reason only', async () => {
    const lifecycle = require('../../src/cluster/lifecycle');
    lifecycle._resetForTests();
    const redis = { connected: false, client: { ping: () => Promise.resolve('PONG') } };
    await withApi(healthyDeps({ channelRedis: redis }), async (port) => {
      const live = await request(port, '/api/health/live');
      assert.strictEqual(live.status, 200);
      assert.deepStrictEqual(live.body, { status: 'ok' });

      const ready = await request(port, '/api/health/ready');
      assert.strictEqual(ready.status, 503);
      assert.deepStrictEqual(ready.body, { status: 'unavailable', reason: 'redis_unavailable' });

      // Legacy path keeps liveness semantics and its shape: Redis down → 200.
      const legacy = await request(port, '/api/health');
      assert.strictEqual(legacy.status, 200);
      assert.strictEqual(legacy.body.status, 'ok');
      assert.ok('insecureDevMode' in legacy.body && 'timestamp' in legacy.body);
    });
  });

  it('draining fails /api/health/ready but not /api/health/live or /api/health', async () => {
    const lifecycle = require('../../src/cluster/lifecycle');
    lifecycle._resetForTests();
    lifecycle.markDraining();
    try {
      await withApi(healthyDeps(), async (port) => {
        assert.strictEqual((await request(port, '/api/health/ready')).body.reason, 'draining');
        assert.strictEqual((await request(port, '/api/health/live')).status, 200);
        assert.strictEqual((await request(port, '/api/health')).status, 200);
      });
    } finally {
      lifecycle._resetForTests();
    }
  });

  it('/api/health and /api/health/live return 503 when a worker respawn failed', async () => {
    const deps = healthyDeps({ workerPool: fakePool({ workers: [{ closed: true }], failed: [0] }) });
    await withApi(deps, async (port) => {
      const legacy = await request(port, '/api/health');
      assert.strictEqual(legacy.status, 503);
      assert.strictEqual(legacy.body.status, 'unhealthy');
      assert.strictEqual(legacy.body.reason, 'worker_failed');
      assert.strictEqual((await request(port, '/api/health/live')).status, 503);
    });
  });
});
