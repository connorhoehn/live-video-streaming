/**
 * WorkerPool respawns a dead mediasoup worker with capped backoff and
 * reports slot health for the liveness probe.
 *
 * A failed restart used to be logged and dropped: the slot stayed on the
 * closed worker forever and, under 'primary' placement, every publish
 * 500'd until someone restarted the pod by hand.
 *
 * Run: node --test test/managers/worker-respawn-retry.test.js
 */

'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const { describe, it, beforeEach, afterEach } = require('node:test');

// ── mediasoup double ────────────────────────────────────────────────────────
class FakeWorker extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.closed = false;
  }
  async createRouter() { return { id: `router-${this.pid}`, closed: false }; }
  async createWebRtcServer() { return { id: `wrs-${this.pid}` }; }
  close() { this.closed = true; }
}

let nextPid = 100;
let failNextCreates = 0;
let createCalls = 0;
const spawned = [];
const fakeMediasoup = {
  createWorker: async () => {
    createCalls += 1;
    if (failNextCreates > 0) {
      failNextCreates -= 1;
      throw new Error('spawn failed');
    }
    const w = new FakeWorker(nextPid++);
    spawned.push(w);
    return w;
  },
};

const Module = require('module');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'mediasoup') return fakeMediasoup;
  return origRequire.apply(this, arguments);
};
const WorkerPool = require('../../src/managers/WorkerPool');
Module.prototype.require = origRequire;

const ENV = {
  MEDIASOUP_WORKERS: '2',
  WORKER_RESPAWN_BACKOFF_MS: '5',
  WORKER_RESPAWN_BACKOFF_MAX_MS: '20',
  WORKER_RESPAWN_MAX_ATTEMPTS: '4',
  WORKER_RESPAWN_DEADLINE_MS: '60000',
  WORKER_SIGNAL_EXIT_GRACE_MS: '1000',
};
let savedEnv;

async function makePool(envOverrides = {}) {
  for (const [k, v] of Object.entries(envOverrides)) process.env[k] = v;
  const pool = new WorkerPool();
  await pool.initialize({
    workerConfig: {},
    routerConfig: { mediaCodecs: [] },
    announcedIp: '127.0.0.1',
    udpBasePort: 41000,
    tcpBasePort: 42000,
  });
  return pool;
}

/** Simulate mediasoup's death of worker `index` and return the respawn promise. */
function killWorker(pool, index) {
  const w = pool.workers[index];
  w.closed = true; // mediasoup marks the worker closed before emitting 'died'
  w.emit('died', new Error('worker died'));
  return pool._respawn.get(index).promise;
}

describe('WorkerPool worker respawn', () => {
  beforeEach(() => {
    savedEnv = {};
    for (const k of Object.keys(ENV)) { savedEnv[k] = process.env[k]; process.env[k] = ENV[k]; }
    failNextCreates = 0;
    createCalls = 0;
    spawned.length = 0;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it('retries a failed respawn until it succeeds', async () => {
    const pool = await makePool();
    const restarted = [];
    pool.on('workerRestarted', (e) => restarted.push(e.index));
    const before = createCalls;
    failNextCreates = 2;

    const pending = killWorker(pool, 0);
    const mid = pool.getHealth();
    assert.deepStrictEqual(mid.respawning, [0], 'slot is respawning, not failed');
    assert.strictEqual(mid.alive, true, 'liveness holds inside the retry window');
    assert.strictEqual(mid.allLive, false, 'readiness fails while the slot is down');

    assert.strictEqual(await pending, true);
    assert.strictEqual(createCalls - before, 3, 'two failures then one success');
    assert.deepStrictEqual(restarted, [0]);
    const h = pool.getHealth();
    assert.deepStrictEqual({ alive: h.alive, allLive: h.allLive, failed: h.failed }, { alive: true, allLive: true, failed: [] });
    assert.strictEqual(pool.workers[0].closed, false);
    await pool.close();
  });

  it('fails liveness once retries are exhausted', async () => {
    const pool = await makePool();
    const failedEvents = [];
    pool.on('workerRespawnFailed', (e) => failedEvents.push(e));
    failNextCreates = 100;

    assert.strictEqual(await killWorker(pool, 0), false);
    const h = pool.getHealth();
    assert.strictEqual(h.alive, false);
    assert.deepStrictEqual(h.failed, [0]);
    assert.strictEqual(failedEvents.length, 1);
    assert.strictEqual(failedEvents[0].attempts, 4);
    await pool.close();
  });

  it('fails liveness when a slot stays down past the deadline', async () => {
    const pool = await makePool({ WORKER_RESPAWN_MAX_ATTEMPTS: '1000', WORKER_RESPAWN_DEADLINE_MS: '30' });
    failNextCreates = 1e9;
    const pending = killWorker(pool, 1);
    assert.strictEqual(pool.getHealth().alive, true);
    await new Promise((r) => setTimeout(r, 50));
    const h = pool.getHealth();
    assert.strictEqual(h.alive, false);
    assert.deepStrictEqual(h.failed, [1]);
    await pool.close(); // must stop the loop
    assert.strictEqual(await pending, false);
  });

  it('close() stops a pending retry and nothing spawns afterwards', async () => {
    const pool = await makePool({ WORKER_RESPAWN_BACKOFF_MS: '50' });
    failNextCreates = 1;
    const pending = killWorker(pool, 0);
    await new Promise((r) => setTimeout(r, 10)); // first attempt failed, sleeping
    const callsAtClose = createCalls;
    await pool.close();
    assert.strictEqual(await pending, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(createCalls, callsAtClose, 'no spawn after close');
  });

  it('ignores died from a worker that no longer owns the slot', async () => {
    const pool = await makePool();
    const old = pool.workers[0];
    await killWorker(pool, 0);
    const calls = createCalls;
    old.emit('died', new Error('late duplicate'));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(createCalls, calls, 'stale worker death does not respawn the slot again');
    await pool.close();
  });

  it('beginShutdown() keeps the workers serving but stops healing them', async () => {
    const pool = await makePool();
    const live = pool.workers.slice();
    pool.beginShutdown();
    assert.strictEqual(pool.isShuttingDown(), true);
    assert.ok(live.every((w) => !w.closed), 'workers stay open for the drain');

    const calls = createCalls;
    const w = pool.workers[0];
    w.closed = true;
    w.emit('died', new Error('[pid:100, code:null, signal:SIGSEGV]'));
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(createCalls, calls, 'no respawn after shutdown began');
    assert.strictEqual(pool._respawn.size, 0);
    await assert.rejects(pool._createWorker(0), (err) => err.code === 'POOL_CLOSING');
    await assert.rejects(pool._restartWorker(1), (err) => err.code === 'POOL_CLOSING');
    assert.strictEqual(createCalls, calls, 'explicit restarts refuse to spawn too');

    await pool.close();
    assert.ok(live.every((w2) => w2.closed), 'close() still closes every worker');
  });

  it('beginShutdown() stops a respawn loop that is waiting to retry', async () => {
    const pool = await makePool({ WORKER_RESPAWN_BACKOFF_MS: '50' });
    failNextCreates = 1;
    const pending = killWorker(pool, 0);
    await new Promise((r) => setTimeout(r, 10)); // first attempt failed, sleeping
    const calls = createCalls;
    pool.beginShutdown();
    assert.strictEqual(await pending, false);
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(createCalls, calls, 'no spawn after shutdown began');
    await pool.close();
  });

  it('a worker that exited on a signal sent to it is not respawned when shutdown begins within the grace period', async () => {
    // A terminal Ctrl-C reaches the mediasoup-worker children too; the
    // child's exit (code 0, no signal) can be processed before this
    // process's own SIGINT handler runs.
    const pool = await makePool({ WORKER_SIGNAL_EXIT_GRACE_MS: '200' });
    const calls = createCalls;
    const w = pool.workers[0];
    w.closed = true;
    w.emit('died', new Error(`[pid:${w.pid}, code:0, signal:null]`));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(createCalls, calls, 'no immediate respawn');
    pool.beginShutdown();
    await new Promise((r) => setTimeout(r, 250));
    assert.strictEqual(createCalls, calls, 'no respawn once shutdown began');
    assert.strictEqual(pool._respawn.size, 0);
    await pool.close();
  });

  it('a worker that exited on a signal sent to it is respawned after the grace period when the process is not shutting down', async () => {
    const pool = await makePool({ WORKER_SIGNAL_EXIT_GRACE_MS: '40' });
    const restarted = [];
    pool.on('workerRestarted', (e) => restarted.push(e.index));
    const w = pool.workers[1];
    w.closed = true;
    w.emit('died', new Error(`[pid:${w.pid}, code:0, signal:null]`));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepStrictEqual(restarted, [], 'waits out the grace period first');
    await new Promise((r) => setTimeout(r, 80));
    assert.deepStrictEqual(restarted, [1]);
    assert.strictEqual(pool.workers[1].closed, false);
    await pool.close();
  });

  it('closes a worker whose router setup failed instead of leaking it', async () => {
    const pool = await makePool();
    const origCreate = fakeMediasoup.createWorker;
    let halfBuilt = null;
    fakeMediasoup.createWorker = async () => {
      const w = await origCreate();
      w.createRouter = async () => { throw new Error('router failed'); };
      halfBuilt = w;
      return w;
    };
    try {
      await assert.rejects(pool._createWorker(0), /router failed/);
    } finally {
      fakeMediasoup.createWorker = origCreate;
    }
    assert.ok(halfBuilt, 'a worker was spawned');
    assert.strictEqual(halfBuilt.closed, true, 'half-built worker was closed');
    assert.notStrictEqual(pool.workers[0], halfBuilt, 'slot keeps its previous worker');
    await pool.close();
  });
});
