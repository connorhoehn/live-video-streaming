/**
 * Room-affine worker placement (2026-10) — WorkerPool + TransportManager.
 *
 * Before this change every transport landed on worker 0: the pool spawned N
 * workers but app.js handed TransportManager only the primary router, so the
 * SFU ran on one core. Now a room (channel arn) is placed on the least-loaded
 * worker at its first transport and all of its transports use that worker's
 * router + WebRtcServer until the last one closes.
 *
 * Covers:
 *   - N rooms over W workers are spread (no worker holds all of them)
 *   - every transport of a room sits on its own worker's router/WebRtcServer
 *   - 'primary' policy and a 1-worker pool keep everything on worker 0
 *   - the placement is released when the room's last transport closes
 *   - a worker death drops only that worker's rooms and transports
 *   - a late close from a dead placement does not corrupt the new one
 *   - placement-policy resolution (auto / spread / primary / clustered)
 *   - cap env parsing (unset / 0 / unlimited / number / garbage)
 *
 * Uses fake workers/routers (no mediasoup subprocess). The real-worker
 * variant is test/managers/worker-placement-mediasoup.test.js.
 *
 * Run: node --test test/managers/worker-placement.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, after } = require('node:test');
const EventEmitter = require('events');
const path = require('path');
const { spawnSync } = require('child_process');

const WorkerPool = require('../../src/managers/WorkerPool');
const TransportManager = require('../../src/managers/TransportManager');
const { parseCapEnv } = require('../../src/config/caps');

// ── fakes ───────────────────────────────────────────────────────────────

let _seq = 0;

function fakeTransport(router, opts) {
  const t = new EventEmitter();
  t.id = `t-${++_seq}`;
  t.closed = false;
  t.observer = new EventEmitter();
  t.appData = {};
  t.iceParameters = {};
  t.iceCandidates = [];
  t.dtlsParameters = {};
  t.createdOn = router.id;
  t.webRtcServer = opts.webRtcServer || null;
  t.setMaxIncomingBitrate = async () => {};
  t.setMinOutgoingBitrate = async () => {};
  t.setMaxOutgoingBitrate = async () => {};
  t.close = () => {
    if (t.closed) return;
    t.closed = true;
    t.observer.emit('close');
  };
  router._transports.add(t);
  return t;
}

function fakeWorkerTuple(index, gen = 0) {
  const worker = new EventEmitter();
  worker.pid = 1000 + index * 10 + gen;
  worker.closed = false;
  worker.close = () => { worker.closed = true; };
  const router = {
    id: `router-${index}-g${gen}`,
    closed: false,
    _transports: new Set(),
    async createWebRtcTransport(opts) { return fakeTransport(router, opts); },
    canConsume: () => true,
  };
  const webRtcServer = { id: `wrs-${index}-g${gen}` };
  return { worker, router, webRtcServer };
}

/** A WorkerPool with `n` fake workers and no mediasoup subprocesses. */
function makePool(n, policy = 'spread') {
  const pool = new WorkerPool();
  const gens = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const t = fakeWorkerTuple(i);
    pool.workers[i] = t.worker;
    pool.routers[i] = t.router;
    pool.webRtcServers[i] = t.webRtcServer;
    pool._producerCounts[i] = 0;
    pool._consumerCounts[i] = 0;
  }
  // _restartWorker → _createWorker: swap in a fresh fake generation.
  pool._createWorker = async (i) => {
    gens[i] += 1;
    const t = fakeWorkerTuple(i, gens[i]);
    pool.workers[i] = t.worker;
    pool.routers[i] = t.router;
    pool.webRtcServers[i] = t.webRtcServer;
    pool._producerCounts[i] = 0;
    pool._consumerCounts[i] = 0;
  };
  pool.setPlacementPolicy(policy);
  return pool;
}

/** Simulate mediasoup's worker death: the router closes its transports. */
function killWorker(pool, i) {
  pool.workers[i].closed = true;
  const r = pool.routers[i];
  r.closed = true;
  for (const t of r._transports) t.close();
}

function makeTm(pool) {
  const primary = pool.getWorker(0);
  const tm = new TransportManager(primary.router, { webRtcServer: primary.webRtcServer });
  tm.setWorkerPool(pool);
  pool.on('workerEvicted', ({ routerId }) => tm.closeTransportsForWorker(routerId));
  return tm;
}

const managers = [];
after(async () => { for (const tm of managers) await tm.cleanup(); });

// ── tests ───────────────────────────────────────────────────────────────

describe('room placement across workers', () => {
  it('spreads N rooms over W workers — no worker holds them all', async () => {
    const pool = makePool(4);
    const tm = makeTm(pool); managers.push(tm);
    for (let r = 0; r < 12; r++) {
      await tm.createProducerTransport({ roomId: `arn:room-${r}`, participantId: 'p1' });
    }
    const rooms = pool.getLoadSnapshot().map((w) => w.rooms);
    assert.deepStrictEqual(rooms, [3, 3, 3, 3], `rooms per worker: ${rooms}`);
    const producers = pool.getLoadSnapshot().map((w) => w.producers);
    assert.deepStrictEqual(producers, [3, 3, 3, 3]);
  });

  it('puts every transport of a room on that room\'s router and WebRtcServer', async () => {
    const pool = makePool(3);
    const tm = makeTm(pool); managers.push(tm);
    const rooms = ['arn:a', 'arn:b', 'arn:c', 'arn:d', 'arn:e'];
    for (const roomId of rooms) {
      await tm.createProducerTransport({ roomId, participantId: 'pub' });
      for (let v = 0; v < 3; v++) await tm.createConsumerTransport({ roomId, participantId: `v${v}` });
    }
    for (const roomId of rooms) {
      const idx = pool.getRoomWorkerIndex(roomId);
      assert.ok(idx !== null, `${roomId} placed`);
      const infos = [...tm.transportsForArn(roomId)];
      assert.strictEqual(infos.length, 4);
      for (const info of infos) {
        assert.strictEqual(info.workerIndex, idx);
        assert.strictEqual(info.routerId, pool.routers[idx].id);
        assert.strictEqual(info.transport.createdOn, pool.routers[idx].id);
        assert.strictEqual(info.transport.webRtcServer, pool.webRtcServers[idx]);
      }
      assert.strictEqual(tm.routerForRoom(roomId), pool.routers[idx]);
    }
    // canConsume asks the transport's own router.
    const someInfo = [...tm.transportsForArn('arn:b')][0];
    let asked = null;
    someInfo.router.canConsume = () => { asked = someInfo.router.id; return true; };
    assert.strictEqual(tm.canConsume(someInfo.transport.id, { producerId: 'x', rtpCapabilities: {} }), true);
    assert.strictEqual(asked, someInfo.router.id);
  });

  it('places a new room on the least-loaded worker', async () => {
    const pool = makePool(2);
    const tm = makeTm(pool); managers.push(tm);
    await tm.createProducerTransport({ roomId: 'arn:big' });    // → worker 0
    await tm.createProducerTransport({ roomId: 'arn:small' });  // → worker 1 (fewer rooms)
    // Close the small room: worker 1 is empty again, so the next room goes there.
    for (const info of [...tm.transportsForArn('arn:small')]) info.transport.close();
    assert.strictEqual(pool.getRoomWorkerIndex('arn:small'), null, 'placement released on last close');
    await tm.createProducerTransport({ roomId: 'arn:next' });
    assert.strictEqual(pool.getRoomWorkerIndex('arn:next'), 1);
  });

  it('primary policy keeps every room on worker 0 (pre-2026-10 behaviour)', async () => {
    const pool = makePool(4, 'primary');
    const tm = makeTm(pool); managers.push(tm);
    for (let r = 0; r < 6; r++) await tm.createConsumerTransport({ roomId: `arn:p-${r}` });
    assert.deepStrictEqual(pool.getLoadSnapshot().map((w) => w.rooms), [6, 0, 0, 0]);
  });

  it('a single-worker pool behaves exactly as before under spread', async () => {
    const pool = makePool(1, 'spread');
    const tm = makeTm(pool); managers.push(tm);
    for (let r = 0; r < 5; r++) {
      const t = await tm.createProducerTransport({ roomId: `arn:s-${r}` });
      assert.strictEqual(t.transport.createdOn, pool.routers[0].id);
      assert.strictEqual(t.transport.webRtcServer, pool.webRtcServers[0]);
    }
  });

  it('roomless (legacy) transports use the primary router and hold no placement', async () => {
    const pool = makePool(3);
    const tm = makeTm(pool); managers.push(tm);
    const t = await tm.createProducerTransport();
    assert.strictEqual(t.transport.createdOn, pool.routers[0].id);
    assert.strictEqual(pool._roomPlacements.size, 0);
  });

  it('releases the placement when transport creation fails', async () => {
    const pool = makePool(2);
    const tm = makeTm(pool); managers.push(tm);
    pool.routers[0].createWebRtcTransport = async () => { throw new Error('boom'); };
    await assert.rejects(tm.createProducerTransport({ roomId: 'arn:fail' }), /boom/);
    assert.strictEqual(pool.getRoomWorkerIndex('arn:fail'), null);
  });
});

describe('worker death', () => {
  it('removes only the dead worker\'s rooms and transports; others are untouched', async () => {
    const pool = makePool(3);
    const tm = makeTm(pool); managers.push(tm);
    const rooms = ['arn:0', 'arn:1', 'arn:2', 'arn:3', 'arn:4', 'arn:5'];
    for (const roomId of rooms) {
      await tm.createProducerTransport({ roomId });
      await tm.createConsumerTransport({ roomId });
    }
    const onDead = rooms.filter((r) => pool.getRoomWorkerIndex(r) === 1);
    const alive = rooms.filter((r) => pool.getRoomWorkerIndex(r) !== 1);
    assert.strictEqual(onDead.length, 2);

    const restarted = new Promise((res) => pool.once('workerRestarted', res));
    killWorker(pool, 1);
    await pool._restartWorker(1, { reason: 'died' });
    const ev = await restarted;
    assert.strictEqual(ev.index, 1);
    assert.strictEqual(ev.reason, 'died');

    for (const r of onDead) {
      assert.strictEqual(pool.getRoomWorkerIndex(r), null, `${r} placement dropped`);
      assert.strictEqual(tm.hasTransportForArn(r), false, `${r} transports closed`);
    }
    for (const r of alive) {
      assert.notStrictEqual(pool.getRoomWorkerIndex(r), null, `${r} still placed`);
      assert.strictEqual([...tm.transportsForArn(r)].length, 2, `${r} transports intact`);
    }
    // Replacement worker's counters start at zero and are not driven negative
    // or otherwise disturbed by closes from the dead generation.
    assert.strictEqual(pool.getLoadSnapshot()[1].producers, 0);
    assert.strictEqual(pool.getLoadSnapshot()[1].consumers, 0);

    // A dropped room can come back and is placed on a live router.
    const t = await tm.createProducerTransport({ roomId: onDead[0] });
    const idx = pool.getRoomWorkerIndex(onDead[0]);
    assert.strictEqual(t.transport.createdOn, pool.routers[idx].id);
    assert.ok(!pool.routers[idx].closed);
  });

  it('eviction without a prior router-close also closes the dead worker\'s transports', async () => {
    const pool = makePool(2);
    const tm = makeTm(pool); managers.push(tm);
    await tm.createProducerTransport({ roomId: 'arn:x' }); // worker 0
    await tm.createProducerTransport({ roomId: 'arn:y' }); // worker 1
    assert.strictEqual(pool.getRoomWorkerIndex('arn:y'), 1);
    await pool._restartWorker(1, { reason: 'explicit' });
    assert.strictEqual(tm.hasTransportForArn('arn:y'), false);
    assert.strictEqual(tm.hasTransportForArn('arn:x'), true);
  });

  it('a late release from a dropped placement does not touch the re-placed room', () => {
    const pool = makePool(2);
    const first = pool.acquireRoom('arn:z');
    pool._dropPlacementsForWorker(first.index);
    const second = pool.acquireRoom('arn:z');
    pool.releaseRoom('arn:z', first.placement); // stale
    assert.strictEqual(pool._roomPlacements.get('arn:z'), second.placement);
    assert.strictEqual(second.placement.refs, 1);
    pool.releaseRoom('arn:z', second.placement);
    assert.strictEqual(pool.getRoomWorkerIndex('arn:z'), null);
  });

  it('skips a dead worker when placing a new room', () => {
    const pool = makePool(3);
    pool.routers[0].closed = true;
    pool.workers[0].closed = true;
    const placed = [pool.acquireRoom('a').index, pool.acquireRoom('b').index, pool.acquireRoom('c').index];
    assert.ok(!placed.includes(0), `placed on ${placed}`);
  });
});

describe('placement policy resolution', () => {
  const R = WorkerPool.resolvePlacementPolicy;
  it('auto: spread on a single node, primary when clustered', () => {
    assert.strictEqual(R(undefined, { clustered: false }).policy, 'spread');
    assert.strictEqual(R('', { clustered: false }).policy, 'spread');
    assert.strictEqual(R('auto', { clustered: true }).policy, 'primary');
  });
  it('explicit primary always wins', () => {
    assert.strictEqual(R('primary', { clustered: false }).policy, 'primary');
  });
  it('explicit spread is refused (with a warning) on a clustered pod', () => {
    const r = R('spread', { clustered: true });
    assert.strictEqual(r.policy, 'primary');
    assert.ok(r.warning && /refused/.test(r.warning));
  });
  it('an unknown value warns and falls back to auto', () => {
    const r = R('round-robin', { clustered: false });
    assert.strictEqual(r.policy, 'spread');
    assert.ok(r.warning);
  });
});

describe('cap env parsing', () => {
  it('unset or empty keeps the default', () => {
    assert.strictEqual(parseCapEnv('X', 50, {}), 50);
    assert.strictEqual(parseCapEnv('X', 50, { X: '' }), 50);
    assert.strictEqual(parseCapEnv('X', 50, { X: '  ' }), 50);
  });
  it('0 and the unlimited words mean no cap', () => {
    for (const v of ['0', '000', 'unlimited', 'UNLIMITED', 'none', 'off', 'infinity']) {
      assert.strictEqual(parseCapEnv('X', 50, { X: v }), Infinity, v);
    }
  });
  it('a positive integer is used as given', () => {
    assert.strictEqual(parseCapEnv('X', 50, { X: '4000' }), 4000);
  });
  it('garbage or negative falls back to the default', () => {
    assert.strictEqual(parseCapEnv('X', 50, { X: 'lots' }), 50);
    assert.strictEqual(parseCapEnv('X', 50, { X: '-3' }), 50);
  });

  // Module-load parsing: run in a child so each env is read fresh.
  function quotaDefaults(env) {
    const root = path.join(__dirname, '..', '..');
    const code = "const Q=require('./src/services/quotaEnforcer');" +
      "const q=new Q({});process.stdout.write(JSON.stringify(q.quotas));";
    const childEnv = { ...process.env, LOG_LEVEL: 'silent', ...env };
    if (!('MAX_CONCURRENT_STREAMS' in env)) delete childEnv.MAX_CONCURRENT_STREAMS;
    const r = spawnSync(process.execPath, ['-e', code], { cwd: root, env: childEnv, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  it('MAX_CONCURRENT_STREAMS: unset → 50, 0 → unlimited (0 internally), N → N', () => {
    assert.strictEqual(quotaDefaults({}).MAX_CONCURRENT_STREAMS, 50);
    assert.strictEqual(quotaDefaults({ MAX_CONCURRENT_STREAMS: '' }).MAX_CONCURRENT_STREAMS, 50);
    assert.strictEqual(quotaDefaults({ MAX_CONCURRENT_STREAMS: '0' }).MAX_CONCURRENT_STREAMS, 0);
    assert.strictEqual(quotaDefaults({ MAX_CONCURRENT_STREAMS: 'unlimited' }).MAX_CONCURRENT_STREAMS, 0);
    assert.strictEqual(quotaDefaults({ MAX_CONCURRENT_STREAMS: '1000' }).MAX_CONCURRENT_STREAMS, 1000);
  });
  it('MAX_TRANSPORTS_PER_POD=0 admits past the old 1000 fallback', async () => {
    const prev = process.env.MAX_TRANSPORTS_PER_POD;
    process.env.MAX_TRANSPORTS_PER_POD = '0';
    try {
      const pool = makePool(1);
      const tm = makeTm(pool); managers.push(tm);
      // Pretend 1500 transports are live; admission must still pass.
      for (let i = 0; i < 1500; i++) tm.transports.set(`fake-${i}`, { transport: { close() {} }, type: 'consumer' });
      assert.doesNotThrow(() => tm._admitTransport());
      process.env.MAX_TRANSPORTS_PER_POD = '1500';
      assert.throws(() => tm._admitTransport(), /pod at capacity/);
      delete process.env.MAX_TRANSPORTS_PER_POD;
      assert.throws(() => tm._admitTransport(), /pod at capacity \(1500\/1000/);
      tm.transports.clear();
    } finally {
      if (prev === undefined) delete process.env.MAX_TRANSPORTS_PER_POD;
      else process.env.MAX_TRANSPORTS_PER_POD = prev;
    }
  });
});
