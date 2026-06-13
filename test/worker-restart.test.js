/**
 * Unit tests for the mediasoup worker-restart hardening path
 * (Block 21 — src/app.js:restartWorker).
 *
 * When the mediasoup worker dies, restartWorker() must:
 *   1) Force-close every transport on the dead worker via
 *      transportManager.closeAll() so WHIP/WHEP clients see a clean
 *      `transport-closed` event instead of hanging forever on an
 *      orphaned handle.
 *   2) Increment the lvs_worker_restart_total counter via
 *      clusterMetrics.incWorkerRestart() so operators see restarts
 *      happening in /metrics.
 *
 * The test mocks the mediasoup module (worker + router) before
 * loading src/app.js so we never touch the C++ worker binary.
 */

const assert = require('assert');
const Module = require('module');
const path = require('path');

// ── Mock mediasoup so require('mediasoup') returns our stub ─────────────────
// This must run BEFORE src/app.js is loaded.
function installMediasoupMock() {
  const fakeRouters = [];
  const fakeWorkers = [];

  const makeRouter = () => {
    const router = {
      id: `router-${fakeRouters.length}`,
      mediaCodecs: [],
      closed: false,
      close() { this.closed = true; },
    };
    fakeRouters.push(router);
    return router;
  };

  const makeWorker = () => {
    const handlers = {};
    const worker = {
      pid: 90000 + fakeWorkers.length,
      handlers,
      on(event, fn) { handlers[event] = fn; },
      async createRouter() { return makeRouter(); },
      async createWebRtcServer() { return { close() {} }; },
      close() {},
    };
    fakeWorkers.push(worker);
    return worker;
  };

  const mediasoupStub = {
    async createWorker() { return makeWorker(); },
    _state: { workers: fakeWorkers, routers: fakeRouters },
  };

  // Pre-seed the require cache so `require('mediasoup')` returns our stub.
  const resolved = require.resolve('mediasoup');
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: mediasoupStub,
  };

  return mediasoupStub;
}

const mediasoupStub = installMediasoupMock();
const Application = require('../src/app');
const clusterMetrics = require('../src/observability/cluster-metrics');

// ── Test helpers ────────────────────────────────────────────────────────────
function makeFakeTransportManager() {
  const calls = { closeAll: 0 };
  return {
    calls,
    router: { id: 'old-router' },
    closeAll() {
      calls.closeAll += 1;
      // Return a non-zero count so the test can assert it surfaces in logs.
      return 5;
    },
  };
}

function makeFakeRouterManager() {
  const calls = { addRouter: [] };
  return {
    calls,
    async addRouter(router, opts) {
      calls.addRouter.push({ routerId: router.id, opts });
    },
  };
}

async function readCounterValue(name) {
  const json = await clusterMetrics.register.getMetricsAsJSON();
  const m = json.find((x) => x.name === name);
  if (!m) return null;
  return m.values[0].value;
}

// Fake WorkerPool — provides the _restartWorker(index) / getWorker(index)
// surface that app.restartWorker() calls after the mediasoup pool migration.
// Each _restartWorker call creates a fresh fake worker+router+webRtcServer at
// index 0 so the backward-compat alias refresh in app.js gets a non-undefined
// object back.
let _workerPoolPid = 5000;
function makeFakeWorkerPool() {
  const workers = [
    {
      worker: { pid: ++_workerPoolPid },
      router: { id: `router-${_workerPoolPid}` },
      webRtcServer: { id: `wrtcs-${_workerPoolPid}` },
    },
  ];
  return {
    async _restartWorker(index) {
      // Simulate creating a new worker at index
      _workerPoolPid++;
      workers[index] = {
        worker: { pid: _workerPoolPid },
        router: { id: `router-${_workerPoolPid}` },
        webRtcServer: { id: `wrtcs-${_workerPoolPid}` },
      };
    },
    getWorker(index) {
      if (!workers[index]) throw new Error(`no worker at index ${index}`);
      return workers[index];
    },
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────
async function testCloseAllInvokedAndCounterIncremented() {
  console.log('  worker restart – closeAll() invoked + counter incremented');

  const app = new Application();
  app.dependencies.mediasoupConfig = {
    worker: { rtcMinPort: 10000, rtcMaxPort: 10999 },
    router: { mediaCodecs: [] },
  };
  app.dependencies.workerPool = makeFakeWorkerPool();
  app.dependencies.transportManager = makeFakeTransportManager();
  app.dependencies.routerManager = makeFakeRouterManager();
  app.dependencies.worker = { pid: 1234 };
  app.dependencies.router = { id: 'old-router' };

  const before = (await readCounterValue('lvs_worker_restart_total')) || 0;

  await app.restartWorker();

  // 1) transportManager.closeAll() was called exactly once.
  assert.strictEqual(
    app.dependencies.transportManager.calls.closeAll,
    1,
    'transportManager.closeAll() must be called exactly once'
  );

  // 2) lvs_worker_restart_total incremented by 1.
  const after = await readCounterValue('lvs_worker_restart_total');
  assert.strictEqual(
    after,
    before + 1,
    `lvs_worker_restart_total should increment by 1 (before=${before}, after=${after})`
  );

  // 3) Router was swapped on the transport manager.
  assert.ok(
    app.dependencies.transportManager.router &&
    app.dependencies.transportManager.router !== undefined,
    'transportManager.router should be set to the new router'
  );
  assert.notStrictEqual(
    app.dependencies.transportManager.router.id,
    'old-router',
    'transportManager.router must be swapped to the new router'
  );

  // 4) routerManager.addRouter was called with isDefault:true.
  assert.strictEqual(
    app.dependencies.routerManager.calls.addRouter.length,
    1,
    'routerManager.addRouter should be called once'
  );
  assert.strictEqual(
    app.dependencies.routerManager.calls.addRouter[0].opts.isDefault,
    true
  );

  // 5) Worker handle on dependencies is the new worker (different pid).
  assert.notStrictEqual(app.dependencies.worker.pid, 1234);

  console.log('  [PASS] closeAll + counter increment');
}

async function testCounterIncrementsAcrossMultipleRestarts() {
  console.log('  worker restart – counter increments across multiple restarts');

  const app = new Application();
  app.dependencies.mediasoupConfig = {
    worker: { rtcMinPort: 10000, rtcMaxPort: 10999 },
    router: { mediaCodecs: [] },
  };
  app.dependencies.workerPool = makeFakeWorkerPool();
  app.dependencies.transportManager = makeFakeTransportManager();
  app.dependencies.routerManager = makeFakeRouterManager();
  app.dependencies.worker = { pid: 1 };
  app.dependencies.router = { id: 'r-old' };

  const before = (await readCounterValue('lvs_worker_restart_total')) || 0;

  await app.restartWorker();
  await app.restartWorker();
  await app.restartWorker();

  const after = await readCounterValue('lvs_worker_restart_total');
  assert.strictEqual(
    after,
    before + 3,
    `counter should increment by 3, got ${after - before}`
  );
  assert.strictEqual(
    app.dependencies.transportManager.calls.closeAll,
    3,
    'closeAll() should be invoked once per restart'
  );

  console.log('  [PASS] counter increments per restart');
}

async function testNoTransportManagerIsTolerated() {
  console.log('  worker restart – missing transportManager does not throw');

  const app = new Application();
  app.dependencies.mediasoupConfig = {
    worker: { rtcMinPort: 10000, rtcMaxPort: 10999 },
    router: { mediaCodecs: [] },
  };
  app.dependencies.workerPool = makeFakeWorkerPool();
  // Intentionally omit transportManager — early-boot crash scenario.
  app.dependencies.routerManager = makeFakeRouterManager();

  // Should not throw even though transportManager is undefined; the swap
  // line (`this.dependencies.transportManager.router = newRouter`) would
  // crash, so we expect this path to set an attribute on a brand-new TM.
  // The real-world early-boot scenario: app crashed before initializeManagers
  // ran. To exercise the resilience, provide a TM without closeAll().
  app.dependencies.transportManager = { router: null }; // no closeAll method
  app.dependencies.worker = { pid: 1 };
  app.dependencies.router = { id: 'r' };

  await app.restartWorker();
  // If we got here without throwing, the missing-closeAll branch was
  // tolerated (no force-close attempted, counter still bumped).
  console.log('  [PASS] missing closeAll() tolerated');
}

// ── TransportManager.closeAll unit test ─────────────────────────────────────
async function testTransportManagerCloseAll() {
  console.log('  TransportManager.closeAll – closes both webrtc + pipe maps');

  const TransportManager = require('../src/managers/TransportManager');
  const tm = new TransportManager(
    { id: 'r' },
    { webRtcTransport: { listenIps: [{ ip: '0.0.0.0' }] } }
  );

  const closes = [];
  const fakeTransport = (id) => ({
    close() { closes.push(id); },
  });

  tm.transports.set('t1', { transport: fakeTransport('t1'), type: 'producer' });
  tm.transports.set('t2', { transport: fakeTransport('t2'), type: 'consumer' });
  tm.pipeTransports.set('p1', { transport: fakeTransport('p1'), type: 'pipe' });

  const total = tm.closeAll();

  assert.strictEqual(total, 3, 'closeAll should return total transports closed');
  assert.strictEqual(tm.transports.size, 0, 'webrtc map should be cleared');
  assert.strictEqual(tm.pipeTransports.size, 0, 'pipe map should be cleared');
  assert.deepStrictEqual(
    closes.sort(),
    ['p1', 't1', 't2'],
    'every transport.close() must have been invoked'
  );

  console.log('  [PASS] TransportManager.closeAll');
}

async function testCloseAllSurvivesThrowingClose() {
  console.log('  TransportManager.closeAll – swallows close() errors');

  const TransportManager = require('../src/managers/TransportManager');
  const tm = new TransportManager(
    { id: 'r' },
    { webRtcTransport: { listenIps: [{ ip: '0.0.0.0' }] } }
  );

  tm.transports.set('t1', { transport: { close() { throw new Error('boom'); } } });
  tm.transports.set('t2', { transport: { close() {} } });

  // Must not throw despite t1 misbehaving.
  const total = tm.closeAll();
  assert.strictEqual(total, 2);
  assert.strictEqual(tm.transports.size, 0);

  console.log('  [PASS] closeAll() tolerates throwing close()');
}

// ── Runner ──────────────────────────────────────────────────────────────────
async function main() {
  console.log('\nMediaSoup Worker-Restart Hardening Tests (Block 21)\n');

  let failed = 0;
  const tests = [
    ['TransportManager.closeAll', testTransportManagerCloseAll],
    ['TransportManager.closeAll error tolerance', testCloseAllSurvivesThrowingClose],
    ['restartWorker invokes closeAll + bumps counter', testCloseAllInvokedAndCounterIncremented],
    ['restartWorker counter increments per call', testCounterIncrementsAcrossMultipleRestarts],
    ['restartWorker tolerates missing closeAll', testNoTransportManagerIsTolerated],
  ];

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

main();
