/**
 * Room-affine worker placement against REAL mediasoup workers (2026-10).
 *
 * Spawns a 2-worker WorkerPool (real mediasoup-worker subprocesses, each with
 * its own WebRtcServer on a random high UDP/TCP port pair), places rooms
 * through TransportManager, then SIGKILLs one worker and checks that only its
 * rooms and transports go away and the replacement accepts new rooms.
 *
 * Skips (does not fail) when the mediasoup worker binary cannot be spawned.
 *
 * Run: node --test test/managers/worker-placement-mediasoup.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, before, after } = require('node:test');

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
process.env.MEDIASOUP_WORKERS = '2';
process.env.LVS_ICE_TRANSPORTS = 'both';

const WorkerPool = require('../../src/managers/WorkerPool');
const TransportManager = require('../../src/managers/TransportManager');

const MEDIA_CODECS = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
  { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
];

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out: ${what}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

let pool = null;
let tm = null;
let skipReason = null;

before(async () => {
  // Random bases in 47000–58999, away from the 40000–40100 range other
  // local stacks bind. Retry a few times on a port clash.
  for (let attempt = 0; attempt < 5 && !pool; attempt++) {
    const udpBase = 47000 + Math.floor(Math.random() * 6000) * 2;
    const p = new WorkerPool();
    try {
      await p.initialize({
        workerConfig: { logLevel: 'error' },
        routerConfig: { mediaCodecs: MEDIA_CODECS },
        announcedIp: '127.0.0.1',
        udpBasePort: udpBase,
        tcpBasePort: udpBase + 100,
        enableUdp: true,
      });
      pool = p;
    } catch (err) {
      try { await p.close(); } catch (_) {}
      if (/spawn|ENOENT|worker binary|EACCES/i.test(err.message)) { skipReason = err.message; break; }
      if (attempt === 4) skipReason = `could not bind worker ports: ${err.message}`;
    }
  }
  if (!pool) return;
  pool.setPlacementPolicy('spread');
  const primary = pool.getWorker(0);
  tm = new TransportManager(primary.router, { webRtcServer: primary.webRtcServer });
  tm.setWorkerPool(pool);
  pool.on('workerEvicted', ({ routerId }) => tm.closeTransportsForWorker(routerId));
});

after(async () => {
  if (tm) await tm.cleanup();
  if (pool) await pool.close();
});

describe('room placement on real mediasoup workers', () => {
  it('spreads rooms and keeps each room on its own worker', async (t) => {
    if (!pool) return t.skip(skipReason || 'mediasoup unavailable');
    assert.strictEqual(pool.workers.length, 2);
    const rooms = ['arn:r0', 'arn:r1', 'arn:r2', 'arn:r3'];
    for (const roomId of rooms) {
      await tm.createProducerTransport({ roomId, participantId: 'pub' });
      await tm.createConsumerTransport({ roomId, participantId: 'sub' });
    }
    const perWorker = pool.getLoadSnapshot().map((w) => w.rooms);
    assert.deepStrictEqual(perWorker, [2, 2], `rooms per worker ${perWorker}`);
    for (const roomId of rooms) {
      const idx = pool.getRoomWorkerIndex(roomId);
      for (const info of tm.transportsForArn(roomId)) {
        assert.strictEqual(info.routerId, pool.routers[idx].id);
        // The ICE candidate port is the room's worker's WebRtcServer port.
        const ports = new Set(info.transport.iceCandidates.map((c) => c.port));
        const expected = new Set([pool._config.udpBasePort + idx, pool._config.tcpBasePort + idx]);
        for (const port of ports) assert.ok(expected.has(port), `${roomId} candidate port ${port} on worker ${idx}`);
      }
    }
  });

  it('a killed worker takes only its own rooms; the replacement serves new rooms', async (t) => {
    if (!pool) return t.skip(skipReason || 'mediasoup unavailable');
    const rooms = ['arn:r0', 'arn:r1', 'arn:r2', 'arn:r3'];
    const doomed = rooms.filter((r) => pool.getRoomWorkerIndex(r) === 1);
    const kept = rooms.filter((r) => pool.getRoomWorkerIndex(r) === 0);
    assert.strictEqual(doomed.length, 2);
    const oldPid = pool.workers[1].pid;
    const restarted = new Promise((res) => pool.once('workerRestarted', res));
    process.kill(oldPid, 'SIGKILL');
    const ev = await withTimeout(restarted, 10000, 'worker restart');
    assert.strictEqual(ev.index, 1);
    assert.strictEqual(ev.reason, 'died');
    assert.notStrictEqual(pool.workers[1].pid, oldPid);

    for (const r of doomed) {
      assert.strictEqual(pool.getRoomWorkerIndex(r), null);
      assert.strictEqual(tm.hasTransportForArn(r), false);
    }
    for (const r of kept) {
      assert.strictEqual(pool.getRoomWorkerIndex(r), 0);
      const infos = [...tm.transportsForArn(r)];
      assert.strictEqual(infos.length, 2);
      for (const info of infos) assert.strictEqual(info.transport.closed, false);
    }
    // New room → the emptier (replacement) worker, on its new router.
    const tr = await tm.createProducerTransport({ roomId: 'arn:after' });
    assert.strictEqual(pool.getRoomWorkerIndex('arn:after'), 1);
    assert.strictEqual(tm.getTransport(tr.id).routerId, pool.routers[1].id);
  });
});
