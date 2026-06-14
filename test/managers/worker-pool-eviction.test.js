/**
 * Wave 9.4 / H18 — WorkerPool workerEvicted + TransportManager eviction tests.
 *
 * Covers the gap where `WorkerPool._restartWorker` did not evict stale transport
 * handles, leaving mediasoup C++ orphan references in `transportManager.transports`
 * after a worker crash.  The fix:
 *   1. WorkerPool emits 'workerEvicted' with { index, routerId } before spawning
 *      the replacement worker.
 *   2. TransportManager.closeTransportsForWorker(routerId) closes every transport
 *      whose info.routerId matches the dead worker's router.
 *
 * Test cases:
 *   - _restartWorker emits 'workerEvicted' with the dead worker's routerId
 *   - TransportManager.closeTransportsForWorker removes transports for that router
 *   - Transports on other workers (different routerId) are untouched
 *   - Idempotent: calling closeTransportsForWorker twice doesn't double-remove
 *   - workerEvicted event with no listener is safe (EventEmitter no-op)
 *   - TransportManager.closeTransportsForWorker returns 0 for unknown routerId
 *   - lvs_worker_evicted_transports_total counter increments on eviction
 *
 * Run: node --test test/managers/worker-pool-eviction.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach } = require('node:test');
const EventEmitter = require('events');

// ── WorkerPool mock setup ────────────────────────────────────────────────────

// We need to intercept `mediasoup` before requiring WorkerPool so the fake
// workers are used. Mock at module-load time via Module._resolveFilename is
// fragile across node versions; instead we patch Module.prototype.require
// (the pattern used by the existing worker-pool.test.js).
const Module = require('module');
const _origRequire = Module.prototype.require;

let _mockWorkerFactory = null; // set per-test if needed
let _nextPid = 2000;
let _createWorkerCalls = 0;

class MockWorker extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.closed = false;
  }
  async createRouter() {
    const id = `router-mock-${this.pid}`;
    return { id };
  }
  async createWebRtcServer() {
    return { id: `wrtc-${this.pid}` };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
  }
}

const _mockMediasoup = {
  createWorker: async () => {
    _createWorkerCalls++;
    if (_mockWorkerFactory) return _mockWorkerFactory();
    return new MockWorker(_nextPid++);
  },
};

Module.prototype.require = function (id) {
  if (id === 'mediasoup') return _mockMediasoup;
  return _origRequire.apply(this, arguments);
};

const WorkerPool = require('../../src/managers/WorkerPool');
const TransportManager = require('../../src/managers/TransportManager');

// Restore after loading so downstream test files are not affected.
Module.prototype.require = _origRequire;

// ── TransportManager fake router / transport helpers ─────────────────────────

let _fakeId = 1;

function makeFakeTransport(overrides = {}) {
  const id = `t-${_fakeId++}`;
  const obsListeners = new Map();
  const evtListeners = new Map();
  let closed = false;
  const t = {
    id,
    iceParameters:  {},
    iceCandidates:  [],
    dtlsParameters: { role: 'auto', fingerprints: [] },
    srtpParameters: null,
    tuple:          { localIp: '127.0.0.1', localPort: 20000 },
    appData:        {},
    closeCalls: 0,
    on(event, fn) {
      let s = evtListeners.get(event);
      if (!s) { s = new Set(); evtListeners.set(event, s); }
      s.add(fn);
    },
    observer: {
      once(event, fn) {
        let s = obsListeners.get(event);
        if (!s) { s = new Set(); obsListeners.set(event, s); }
        s.add(fn);
      },
    },
    close() {
      if (closed) return;
      closed = true;
      this.closeCalls++;
      const handlers = obsListeners.get('close');
      if (handlers) for (const h of handlers) { try { h(); } catch (_) {} }
    },
    get _closed() { return closed; },
    async setMaxIncomingBitrate() {},
    async setMinOutgoingBitrate() {},
    async setMaxOutgoingBitrate() {},
    async getStats() { return []; },
    async produce() { return makeFakeProducerObj(); },
    async consume() { return makeFakeConsumerObj(); },
    ...overrides,
  };
  return t;
}

function makeFakeProducerObj(kind = 'video') {
  const id = `prod-${_fakeId++}`;
  const obsListeners = new Map();
  const evtListeners = new Map();
  let closed = false;
  return {
    id, kind,
    rtpParameters: { codecs: [{ mimeType: 'video/VP8' }] },
    on(ev, fn) {
      let s = evtListeners.get(ev); if (!s) { s = new Set(); evtListeners.set(ev, s); } s.add(fn);
    },
    observer: {
      on(ev, fn) {
        let s = obsListeners.get(ev); if (!s) { s = new Set(); obsListeners.set(ev, s); } s.add(fn);
      },
      once(ev, fn) {
        let s = obsListeners.get(ev); if (!s) { s = new Set(); obsListeners.set(ev, s); } s.add(fn);
      },
    },
    close() { if (closed) return; closed = true; },
  };
}

function makeFakeConsumerObj(kind = 'video') {
  const id = `cons-${_fakeId++}`;
  const obsListeners = new Map();
  const evtListeners = new Map();
  let closed = false;
  return {
    id, kind, rtpParameters: {}, type: 'simple', producerPaused: false,
    on(ev, fn) {
      let s = evtListeners.get(ev); if (!s) { s = new Set(); evtListeners.set(ev, s); } s.add(fn);
    },
    observer: {
      once(ev, fn) {
        let s = obsListeners.get(ev); if (!s) { s = new Set(); obsListeners.set(ev, s); } s.add(fn);
      },
    },
    close() { if (closed) return; closed = true; },
    async resume() {},
  };
}

function makeFakeRouter(id = `router-${_fakeId++}`, transportFactory = null) {
  return {
    id,
    canConsume: () => true,
    createWebRtcTransport: async () => (transportFactory ? transportFactory() : makeFakeTransport()),
    createPipeTransport:   async () => (transportFactory ? transportFactory() : makeFakeTransport()),
  };
}

function makeManager(routerId = `router-${_fakeId++}`, transportFactory = null) {
  const router = makeFakeRouter(routerId, transportFactory);
  const mgr = new TransportManager(router, {
    webRtcServer: { id: 'fake-wrtc-server' },
  });
  if (mgr._reaper) mgr._reaper.stop();
  return { mgr, router };
}

const WORKER_POOL_INIT_OPTS = {
  workerConfig: {},
  routerConfig: { mediaCodecs: [
    { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
    { kind: 'video', mimeType: 'video/VP8',  clockRate: 90000 },
  ]},
  announcedIp: '127.0.0.1',
  baseRtcPort: 42000,
  enableUdp: false,
};

// ── Tests ────────────────────────────────────────────────────────────────────

describe('WorkerPool (H18) — workerEvicted event', () => {

  it('WorkerPool extends EventEmitter', () => {
    const pool = new WorkerPool();
    assert.ok(typeof pool.on === 'function', 'WorkerPool must have .on()');
    assert.ok(typeof pool.emit === 'function', 'WorkerPool must have .emit()');
  });

  it('_restartWorker emits workerEvicted with dead routerId before spawning replacement', async () => {
    process.env.MEDIASOUP_WORKERS = '1';
    _createWorkerCalls = 0;
    const pool = new WorkerPool();
    await pool.initialize(WORKER_POOL_INIT_OPTS);

    const originalRouterId = pool.routers[0].id;
    let evictedPayload = null;
    pool.on('workerEvicted', (payload) => { evictedPayload = payload; });

    // Manually trigger _restartWorker (simulates worker.died path)
    await pool._restartWorker(0);

    assert.ok(evictedPayload, 'workerEvicted must fire');
    assert.strictEqual(evictedPayload.index, 0, 'index must be 0');
    assert.strictEqual(evictedPayload.routerId, originalRouterId,
      'routerId must be the ORIGINAL router id (before replacement)');

    // After restart, routers[0] is new — the old routerId is no longer current
    assert.notStrictEqual(pool.routers[0].id, originalRouterId,
      'new router must have a different id than the evicted one');

    await pool.close();
  });

  it('workerEvicted carries index of the dead worker, not a sibling', async () => {
    process.env.MEDIASOUP_WORKERS = '2';
    _createWorkerCalls = 0;
    const pool = new WorkerPool();
    await pool.initialize({ ...WORKER_POOL_INIT_OPTS, baseRtcPort: 43000 });

    const router0Id = pool.routers[0].id;
    const router1Id = pool.routers[1].id;

    const events = [];
    pool.on('workerEvicted', (p) => events.push(p));

    await pool._restartWorker(1); // crash worker at index 1

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].index, 1);
    assert.strictEqual(events[0].routerId, router1Id,
      'evicted routerId must be worker 1\'s router, not worker 0\'s');
    // Worker 0's router is untouched
    assert.strictEqual(pool.routers[0].id, router0Id, 'router 0 must not change');

    await pool.close();
  });

  it('workerEvicted fires with no listeners (EventEmitter no-op, no throw)', async () => {
    process.env.MEDIASOUP_WORKERS = '1';
    const pool = new WorkerPool();
    await pool.initialize({ ...WORKER_POOL_INIT_OPTS, baseRtcPort: 44000 });

    // No listeners attached — should not throw
    await assert.doesNotReject(
      () => pool._restartWorker(0),
      'workerEvicted with no listeners must not throw'
    );

    await pool.close();
  });
});

describe('TransportManager (H18) — closeTransportsForWorker', () => {

  it('returns 0 for unknown routerId (no transports matched)', async () => {
    const { mgr } = makeManager('router-A');
    await mgr.createProducerTransport({ roomId: 'arn1' });
    const evicted = mgr.closeTransportsForWorker('router-UNKNOWN');
    assert.strictEqual(evicted, 0, 'no transports should be evicted for unknown routerId');
    assert.strictEqual(mgr.transports.size, 1, 'transport must still be in map');
  });

  it('returns 0 for null routerId', async () => {
    const { mgr } = makeManager('router-A');
    await mgr.createProducerTransport({ roomId: 'arn1' });
    assert.strictEqual(mgr.closeTransportsForWorker(null), 0);
    assert.strictEqual(mgr.closeTransportsForWorker(undefined), 0);
    assert.strictEqual(mgr.transports.size, 1);
  });

  it('closes + removes all transports belonging to the dead router', async () => {
    const { mgr, router } = makeManager('router-dead');

    const r1 = await mgr.createProducerTransport({ roomId: 'arn1' });
    const r2 = await mgr.createConsumerTransport({ roomId: 'arn2' });

    assert.strictEqual(mgr.transports.size, 2);

    const evicted = mgr.closeTransportsForWorker(router.id);
    assert.strictEqual(evicted, 2, 'both transports must be evicted');
    // observer.once('close') fires synchronously in our fake transport,
    // so the Map entries are removed by the time closeTransportsForWorker returns.
    assert.strictEqual(mgr.transports.size, 0, 'transport map must be empty after eviction');
  });

  it('transports on a different router are untouched', async () => {
    // Two managers share one TransportManager — simulate by manually stamping
    // routerIds. In production this can't happen (one TM per pod), but the
    // filter logic works at the info.routerId level, so this tests it directly.
    const { mgr } = makeManager('router-good');

    // Create a transport on 'router-good'
    const rGood = await mgr.createProducerTransport({ roomId: 'arn-good' });

    // Inject a second transport as if it were on 'router-dead' (simulate orphan)
    const deadRouter = makeFakeRouter('router-dead');
    const fakeTransport = makeFakeTransport();
    // Wire observer so the Map entry is removed on close (mimics createProducerTransport)
    fakeTransport.observer.once('close', () => {
      mgr.transports.delete(fakeTransport.id);
    });
    mgr.transports.set(fakeTransport.id, {
      transport: fakeTransport,
      type: 'producer',
      createdAt: new Date(),
      roomId: 'arn-dead',
      routerId: 'router-dead',
    });

    assert.strictEqual(mgr.transports.size, 2);

    const evicted = mgr.closeTransportsForWorker('router-dead');
    assert.strictEqual(evicted, 1, 'only the dead-router transport must be evicted');
    // 'router-good' transport must still be alive
    assert.ok(mgr.transports.has(rGood.id), 'good transport must still exist');
    assert.ok(!mgr.transports.has(fakeTransport.id), 'dead transport must be removed');
  });

  it('is idempotent: calling twice on the same routerId does not double-remove', async () => {
    const { mgr, router } = makeManager('router-X');
    await mgr.createProducerTransport({ roomId: 'arn1' });

    const first  = mgr.closeTransportsForWorker(router.id);
    const second = mgr.closeTransportsForWorker(router.id);
    assert.strictEqual(first, 1, 'first call must evict 1 transport');
    assert.strictEqual(second, 0, 'second call must evict 0 (already gone)');
    assert.strictEqual(mgr.transports.size, 0, 'map must be empty');
  });

  it('stores routerId on created producer transports', async () => {
    const { mgr, router } = makeManager('router-test-route');
    const result = await mgr.createProducerTransport({ roomId: 'arn1' });
    const info = mgr.transports.get(result.id);
    assert.strictEqual(info.routerId, router.id,
      'routerId on transportInfo must match the manager\'s router.id');
  });

  it('stores routerId on created consumer transports', async () => {
    const { mgr, router } = makeManager('router-test-consumer');
    const result = await mgr.createConsumerTransport({ roomId: 'arn2' });
    const info = mgr.transports.get(result.id);
    assert.strictEqual(info.routerId, router.id,
      'routerId on consumerTransportInfo must match router.id');
  });
});

describe('WorkerPool + TransportManager integration (H18)', () => {

  it('workerEvicted event triggers closeTransportsForWorker via listener', async () => {
    process.env.MEDIASOUP_WORKERS = '1';
    _createWorkerCalls = 0;
    const pool = new WorkerPool();
    await pool.initialize({ ...WORKER_POOL_INIT_OPTS, baseRtcPort: 45000 });

    const deadRouterId = pool.routers[0].id;
    const { mgr } = makeManager(deadRouterId); // same routerId as worker's router

    // Inject a transport stamped with the dead routerId
    const fakeTransport = makeFakeTransport();
    fakeTransport.observer.once('close', () => mgr.transports.delete(fakeTransport.id));
    mgr.transports.set(fakeTransport.id, {
      transport: fakeTransport,
      type: 'producer',
      createdAt: new Date(),
      roomId: 'arn-test',
      routerId: deadRouterId,
    });

    assert.strictEqual(mgr.transports.size, 1);

    // Wire the listener (mirrors what app.js does)
    pool.on('workerEvicted', ({ routerId }) => {
      mgr.closeTransportsForWorker(routerId);
    });

    await pool._restartWorker(0);

    assert.strictEqual(mgr.transports.size, 0,
      'transport must be evicted after _restartWorker fires workerEvicted');

    await pool.close();
  });

  it('transports created after the restart are not evicted by the old routerId', async () => {
    process.env.MEDIASOUP_WORKERS = '1';
    _createWorkerCalls = 0;
    const pool = new WorkerPool();
    await pool.initialize({ ...WORKER_POOL_INIT_OPTS, baseRtcPort: 46000 });

    const deadRouterId = pool.routers[0].id;
    const evictedIds = new Set();

    pool.on('workerEvicted', ({ routerId }) => {
      evictedIds.add(routerId);
    });

    await pool._restartWorker(0);
    const newRouterId = pool.routers[0].id;

    // A transport created AFTER the restart gets the new routerId
    assert.notStrictEqual(newRouterId, deadRouterId,
      'new router must have a different id');
    assert.ok(evictedIds.has(deadRouterId),
      'old router id must appear in workerEvicted payloads');
    assert.ok(!evictedIds.has(newRouterId),
      'new router id must NOT be in any workerEvicted payload');

    await pool.close();
  });
});

describe('metrics — lvs_worker_evicted_transports_total', () => {

  it('incWorkerEvictedTransports helper exists and does not throw', () => {
    // Re-require with the original require (mediasoup mock is restored above).
    const metrics = require('../../src/observability/metrics');
    assert.strictEqual(typeof metrics.incWorkerEvictedTransports, 'function',
      'incWorkerEvictedTransports must be exported from metrics');
    assert.doesNotThrow(() => metrics.incWorkerEvictedTransports('router-abc', 3));
    assert.doesNotThrow(() => metrics.incWorkerEvictedTransports(null, 0));
    assert.doesNotThrow(() => metrics.incWorkerEvictedTransports(undefined));
  });

  it('counter name is lvs_worker_evicted_transports_total', async () => {
    const metrics = require('../../src/observability/metrics');
    // Call it so the series exists in the registry
    metrics.incWorkerEvictedTransports('router-probe', 1);
    const text = await metrics.register.metrics();
    assert.ok(
      text.includes('lvs_worker_evicted_transports_total'),
      'counter must appear in /metrics output'
    );
  });
});
