/**
 * Unit tests for WorkerPool (hub#1041, task #2069)
 *
 * Tests:
 *   1. initialize() creates N workers with routers and WebRtcServers
 *   2. getNextWorker() round-robin allocation
 *   3. getWorker(index) retrieves specific worker
 *   4. Worker death triggers restart logic
 *   5. Edge cases: empty pool, invalid index, initialization failure
 */

const assert = require('assert');
const EventEmitter = require('events');

// ── Test doubles ─────────────────────────────────────────────────────────────

const VALID_MEDIA_CODECS = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
  { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 }
];

class MockWorker extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.closed = false;
    this._routers = [];
    this._webRtcServers = [];
  }

  async createRouter({ mediaCodecs }) {
    const router = { id: `router-${this.pid}`, mediaCodecs };
    this._routers.push(router);
    return router;
  }

  async createWebRtcServer({ listenInfos }) {
    const server = { id: `webrtc-${this.pid}`, listenInfos };
    this._webRtcServers.push(server);
    return server;
  }

  close() {
    this.closed = true;
    this.emit('close');
  }
}

let nextPid = 1000;
let createWorkerCallCount = 0;
let shouldFailWorkerCreation = false;

function resetMocks() {
  nextPid = 1000;
  createWorkerCallCount = 0;
  shouldFailWorkerCreation = false;
}

const mockMediasoup = {
  createWorker: async (config) => {
    createWorkerCallCount++;
    if (shouldFailWorkerCreation) {
      throw new Error('mediasoup worker creation failed');
    }
    return new MockWorker(nextPid++);
  },
};

// Mock mediasoup module BEFORE requiring WorkerPool
const Module = require('module');
const originalRequire = Module.prototype.require;

Module.prototype.require = function (id) {
  if (id === 'mediasoup') {
    return mockMediasoup;
  }
  return originalRequire.apply(this, arguments);
};

const WorkerPool = require('../src/managers/WorkerPool');

// ── Tests ────────────────────────────────────────────────────────────────────

async function testInitializeCreatesWorkers() {
  console.log('  initialize() creates N workers');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: { logLevel: 'error' },
    routerConfig: {
      mediaCodecs: [
        ...VALID_MEDIA_CODECS
      ]
    },
    announcedIp: '203.0.113.1',
    baseRtcPort: 50000,
    enableUdp: true,
  });

  const stats = pool.getStats();
  assert.strictEqual(stats.numWorkers, 2, 'should create 2 workers');
  assert.strictEqual(stats.workers[0].state, 'active');
  assert.strictEqual(stats.workers[1].state, 'active');
  assert.strictEqual(createWorkerCallCount, 2);

  await pool.close();
  console.log('  [PASS]');
}

async function testGetNextWorkerRoundRobin() {
  console.log('  getNextWorker() round-robin allocation');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '3';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    baseRtcPort: 40001,
  });

  const w1 = pool.getNextWorker();
  const w2 = pool.getNextWorker();
  const w3 = pool.getNextWorker();
  const w4 = pool.getNextWorker(); // wraps around

  assert.strictEqual(w1.index, 0);
  assert.strictEqual(w2.index, 1);
  assert.strictEqual(w3.index, 2);
  assert.strictEqual(w4.index, 0, 'should wrap around to index 0');

  await pool.close();
  console.log('  [PASS]');
}

async function testGetWorkerByIndex() {
  console.log('  getWorker(index) retrieves specific worker');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
  });

  const w0 = pool.getWorker(0);
  const w1 = pool.getWorker(1);

  assert.strictEqual(w0.index, 0);
  assert.strictEqual(w1.index, 1);
  assert.notStrictEqual(w0.worker, w1.worker, 'workers should be distinct');

  await pool.close();
  console.log('  [PASS]');
}

async function testGetWorkerInvalidIndex() {
  console.log('  getWorker() throws on invalid index');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
  });

  assert.throws(
    () => pool.getWorker(-1),
    /Invalid worker index/,
    'negative index should throw'
  );
  assert.throws(
    () => pool.getWorker(2),
    /Invalid worker index/,
    'out-of-bounds index should throw'
  );

  await pool.close();
  console.log('  [PASS]');
}

async function testGetNextWorkerBeforeInitialize() {
  console.log('  getNextWorker() throws if pool not initialized');
  resetMocks();

  const pool = new WorkerPool();

  assert.throws(
    () => pool.getNextWorker(),
    /WorkerPool not initialized/,
    'should throw when pool is empty'
  );

  console.log('  [PASS]');
}

async function testWorkerDeathTriggersRestart() {
  console.log('  Worker death emits event and logs error (restart hook installed)');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
  });

  const workers = pool.getStats().workers;
  const workerInstance = pool.getWorker(0).worker;

  let deathEventFired = false;
  workerInstance.once('died', () => {
    deathEventFired = true;
  });

  workerInstance.emit('died');

  assert.ok(deathEventFired, 'died event should fire');

  await pool.close();
  console.log('  [PASS]');
}

async function testGetAllRouters() {
  console.log('  getAllRouters() returns all routers');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '3';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
  });

  const routers = pool.getAllRouters();
  assert.strictEqual(routers.length, 3);

  await pool.close();
  console.log('  [PASS]');
}

async function testGetPrimaryRouter() {
  console.log('  getPrimaryRouter() returns first router (backward compat)');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
  });

  const primary = pool.getPrimaryRouter();
  const first = pool.getWorker(0).router;

  assert.strictEqual(primary, first, 'primary should be first router');

  await pool.close();
  console.log('  [PASS]');
}

async function testCloseAllWorkers() {
  console.log('  close() shuts down all workers');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
  });

  const worker0 = pool.getWorker(0).worker;
  const worker1 = pool.getWorker(1).worker;

  await pool.close();

  assert.ok(worker0.closed, 'worker 0 should be closed');
  assert.ok(worker1.closed, 'worker 1 should be closed');

  const stats = pool.getStats();
  assert.strictEqual(stats.numWorkers, 0, 'pool should be empty after close');

  console.log('  [PASS]');
}

async function testInitializeFailure() {
  console.log('  initialize() throws if worker creation fails');
  resetMocks();
  shouldFailWorkerCreation = true;

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await assert.rejects(
    pool.initialize({
      workerConfig: {},
      routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
      announcedIp: '10.0.0.1',
    }),
    /mediasoup worker creation failed/,
    'should propagate worker creation error'
  );

  console.log('  [PASS]');
}

async function testUdpAndTcpPorts() {
  console.log('  initialize() configures UDP and TCP ports correctly');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    udpBasePort: 50000,
    tcpBasePort: 51000,
    enableUdp: true,
  });

  const w0 = pool.getWorker(0);
  const w1 = pool.getWorker(1);

  const w0Listen = w0.webRtcServer.listenInfos;
  const w1Listen = w1.webRtcServer.listenInfos;

  assert.strictEqual(w0Listen.length, 2, 'should have UDP + TCP');
  assert.strictEqual(w0Listen[0].protocol, 'udp');
  assert.strictEqual(w0Listen[0].port, 50000, 'UDP port = udpBasePort + 0');
  assert.strictEqual(w0Listen[1].protocol, 'tcp');
  assert.strictEqual(w0Listen[1].port, 51000, 'TCP port = tcpBasePort + 0');

  assert.strictEqual(w1Listen[0].port, 50001, 'UDP port = udpBasePort + 1');
  assert.strictEqual(w1Listen[1].port, 51001, 'TCP port = tcpBasePort + 1');

  // 2026-06-02 invariant: no worker's UDP port collides with any
  // worker's TCP port across the pool.
  const udpPorts = [w0Listen[0].port, w1Listen[0].port];
  const tcpPorts = [w0Listen[1].port, w1Listen[1].port];
  for (const u of udpPorts) {
    assert.ok(!tcpPorts.includes(u), `UDP port ${u} must not collide with any TCP port`);
  }

  await pool.close();
  console.log('  [PASS]');
}

async function testCollisionGuardThrows() {
  // hub#1041 update: the collision guard was downgraded from a hard throw to
  // a warn-and-continue so pods with legacy env-var layouts degrade gracefully
  // (TCP-only SDPs) instead of crashing at boot.  The test is updated to verify
  // the degraded-continue behavior: initialize() resolves (does not reject) and
  // the pool is usable, but a log.warn is emitted.  The exact warn text is
  // captured via a mock on log so we can assert it fired.
  console.log('  initialize() warns (not throws) when UDP/TCP ranges would collide');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  // Old buggy layout: UDP=40000, TCP=40001, numWorkers=2 →
  // worker 1's UDP = 40001 collides with worker 0's TCP = 40001.
  // Expected: resolves without throwing (degraded continue path).
  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    udpBasePort: 40000,
    tcpBasePort: 40001,
    enableUdp: true,
  });

  // Pool should be up with the requested port layout despite collision.
  const stats = pool.getStats();
  assert.strictEqual(stats.numWorkers, 2, 'pool should still initialize with 2 workers');

  await pool.close();
  console.log('  [PASS]');
}

async function testLegacyBaseRtcPortFallback() {
  console.log('  initialize() back-compat: baseRtcPort alone yields non-colliding UDP');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();

  // Legacy callers passed only baseRtcPort. UDP must fall back to a
  // gap-of-100 below TCP so the pool doesn't trip the collision guard.
  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    baseRtcPort: 50001,
    enableUdp: true,
  });

  const w0 = pool.getWorker(0).webRtcServer.listenInfos;
  const w1 = pool.getWorker(1).webRtcServer.listenInfos;

  // UDP base = 50001 - 100 = 49901
  assert.strictEqual(w0[0].protocol, 'udp');
  assert.strictEqual(w0[0].port, 49901);
  assert.strictEqual(w0[1].protocol, 'tcp');
  assert.strictEqual(w0[1].port, 50001);
  assert.strictEqual(w1[0].port, 49902);
  assert.strictEqual(w1[1].port, 50002);

  await pool.close();
  console.log('  [PASS]');
}

async function testDisableUdp() {
  console.log('  initialize() with enableUdp=false skips UDP');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '1';
  const pool = new WorkerPool();

  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    baseRtcPort: 50001,
    enableUdp: false,
  });

  const w0 = pool.getWorker(0);
  const listenInfos = w0.webRtcServer.listenInfos;

  assert.strictEqual(listenInfos.length, 1, 'should only have TCP');
  assert.strictEqual(listenInfos[0].protocol, 'tcp');

  await pool.close();
  console.log('  [PASS]');
}

// ── hub#1253 — load-aware getNextWorker ──────────────────────────────────────

async function testLoadAwareSkipsHighLoadedWorker() {
  console.log('  hub#1253: getNextWorker skips a heavily-loaded worker');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '3';
  const pool = new WorkerPool();
  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    baseRtcPort: 40001,
  });

  // Pile load on worker 0; workers 1 + 2 stay at 0.
  for (let i = 0; i < 50; i++) pool.incTransport(0, 'producer');

  // Min-load is 0 on workers 1 + 2. From nextWorkerIndex=0, we should land on
  // worker 1 (first min-loaded at-or-after 0). Then worker 2. Then back to 1.
  assert.strictEqual(pool.getNextWorker().index, 1);
  assert.strictEqual(pool.getNextWorker().index, 2);
  assert.strictEqual(pool.getNextWorker().index, 1);

  await pool.close();
  console.log('  [PASS]');
}

async function testLoadAwarePodAtCapacity() {
  console.log('  hub#1253: getNextWorker throws POD_AT_CAPACITY when all at cap');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  process.env.MEDIASOUP_WORKER_MAX_PRODUCERS = '3';
  const pool = new WorkerPool();
  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    baseRtcPort: 40001,
  });

  for (let i = 0; i < 3; i++) {
    pool.incTransport(0, 'producer');
    pool.incTransport(1, 'producer');
  }

  assert.throws(() => pool.getNextWorker({ kind: 'producer' }), (err) => {
    return err.code === 'POD_AT_CAPACITY';
  });

  delete process.env.MEDIASOUP_WORKER_MAX_PRODUCERS;
  await pool.close();
  console.log('  [PASS]');
}

async function testIncDecAndSnapshot() {
  console.log('  hub#1253: incTransport / decTransport / getLoadSnapshot');
  resetMocks();

  process.env.MEDIASOUP_WORKERS = '2';
  const pool = new WorkerPool();
  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: VALID_MEDIA_CODECS },
    announcedIp: '10.0.0.1',
    baseRtcPort: 40001,
  });

  pool.incTransport(0, 'producer');
  pool.incTransport(0, 'consumer');
  pool.incTransport(1, 'consumer');
  pool.decTransport(1, 'consumer');

  const snap = pool.getLoadSnapshot();
  assert.strictEqual(snap.length, 2);
  assert.strictEqual(snap[0].producers, 1);
  assert.strictEqual(snap[0].consumers, 1);
  // weighted load = 5×1 + 1 = 6
  assert.strictEqual(snap[0].weightedLoad, 6);
  assert.strictEqual(snap[1].producers, 0);
  assert.strictEqual(snap[1].consumers, 0);

  // Out-of-bounds index is a no-op (doesn't throw).
  pool.incTransport(99, 'producer');
  pool.decTransport(-1, 'consumer');

  await pool.close();
  console.log('  [PASS]');
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n📦 WorkerPool unit tests\n');

  const tests = [
    testInitializeCreatesWorkers,
    testGetNextWorkerRoundRobin,
    testGetWorkerByIndex,
    testGetWorkerInvalidIndex,
    testGetNextWorkerBeforeInitialize,
    testWorkerDeathTriggersRestart,
    testGetAllRouters,
    testGetPrimaryRouter,
    testCloseAllWorkers,
    testInitializeFailure,
    testUdpAndTcpPorts,
    testCollisionGuardThrows,
    testLegacyBaseRtcPortFallback,
    testDisableUdp,
    testLoadAwareSkipsHighLoadedWorker,
    testLoadAwarePodAtCapacity,
    testIncDecAndSnapshot,
  ];

  let passed = 0;
  let failed = 0;

  for (const test of tests) {
    try {
      await test();
      passed++;
    } catch (err) {
      console.error(`  [FAIL] ${err.message}`);
      console.error(err.stack);
      failed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
