/**
 * WorkerPool and process signals, against real mediasoup workers.
 *
 * mediasoup's Worker constructor registers process.once('SIGINT'|'SIGTERM')
 * listeners that close the worker (node_modules/mediasoup/node/lib/Worker.js
 * 3.20.5, lines 232-233; onSignal at 421). Left in place they close every
 * router and transport the moment the pod gets SIGTERM, before the drain in
 * src/cluster/lifecycle.js can wait for sessions. A worker that dies (as
 * opposed to being closed) never removes them, so each respawn would add
 * another pair.
 *
 * Covers:
 *   - creating a worker leaves the process signal listeners exactly as
 *     they were: mediasoup's are removed, the application's and other
 *     libraries' are kept; a SIGTERM emitted afterwards does not close it
 *   - the same holds for the pool's initial workers, an explicit restart
 *     and a respawn after the worker process is killed
 *   - mediasoup-worker children do not outlive the Node parent on any exit
 *     path: process.exit() with workers open, an uncaught exception, and a
 *     SIGKILL of the parent (the child sees its control channel close)
 *
 * Skips when a mediasoup worker cannot be spawned here.
 *
 * Run: node --test test/managers/worker-pool-signal-listeners.test.js
 */

'use strict';

const assert = require('assert');
const dgram = require('dgram');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { describe, it, before } = require('node:test');

const WorkerPool = require('../../src/managers/WorkerPool');

const REPO_ROOT = path.join(__dirname, '..', '..');
const SIGNALS = ['SIGINT', 'SIGTERM'];

let skipReason = null;
before(async () => {
  try {
    const w = await require('mediasoup').createWorker({ logLevel: 'error' });
    w.close();
  } catch (err) {
    skipReason = `mediasoup worker unavailable: ${err.message}`;
  }
});

function listenerSnapshot() {
  return Object.fromEntries(SIGNALS.map((s) => [s, process.rawListeners(s).slice()]));
}

function assertListenersUnchanged(before, label) {
  for (const s of SIGNALS) {
    assert.deepStrictEqual(process.rawListeners(s), before[s], `${label}: ${s} listeners changed`);
  }
}

function freePort(kind) {
  return new Promise((resolve, reject) => {
    if (kind === 'udp') {
      const sock = dgram.createSocket('udp4');
      sock.once('error', reject);
      sock.bind(0, () => { const p = sock.address().port; sock.close(() => resolve(p)); });
    } else {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    }
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

async function waitGone(pid, ms) {
  const deadline = Date.now() + ms;
  while (pidAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return !pidAlive(pid);
}

describe('WorkerPool removes mediasoup process signal listeners', () => {
  it('createWorkerWithoutSignalListeners keeps only the listeners that were already there', async (t) => {
    if (skipReason) return t.skip(skipReason);
    // An application handler and another library's once-handler.
    const appHandler = () => {};
    const otherLibHandler = () => {};
    process.on('SIGTERM', appHandler);
    process.once('SIGINT', otherLibHandler);
    t.after(() => {
      process.removeListener('SIGTERM', appHandler);
      process.removeListener('SIGINT', otherLibHandler);
    });
    const before = listenerSnapshot();

    const worker = await WorkerPool.createWorkerWithoutSignalListeners({ logLevel: 'error' });
    t.after(() => worker.close());
    assertListenersUnchanged(before, 'after createWorker');
    assert.ok(process.listeners('SIGTERM').includes(appHandler), 'application handler kept');
    assert.ok(process.listeners('SIGINT').includes(otherLibHandler), 'other library handler kept');
    if (typeof worker.onSignal === 'function') {
      for (const s of SIGNALS) assert.ok(!process.listeners(s).includes(worker.onSignal), `mediasoup ${s} listener removed`);
    }

    // What the listener would have done on a real signal.
    process.emit('SIGTERM', 'SIGTERM');
    assert.strictEqual(worker.closed, false, 'a SIGTERM no longer closes the worker');
    await worker.dump(); // and it still answers requests
  });

  it('the pool leaves signal listeners unchanged across initialize, restart and respawn, and close() ends every worker', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const saved = { MEDIASOUP_WORKERS: process.env.MEDIASOUP_WORKERS, WORKER_RESPAWN_BACKOFF_MS: process.env.WORKER_RESPAWN_BACKOFF_MS };
    process.env.MEDIASOUP_WORKERS = '1';
    process.env.WORKER_RESPAWN_BACKOFF_MS = '10';
    t.after(() => {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    });

    const before = listenerSnapshot();
    const pool = new WorkerPool();
    t.after(() => pool.close());
    await pool.initialize({
      workerConfig: { logLevel: 'error' },
      routerConfig: { mediaCodecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 }] },
      announcedIp: '127.0.0.1',
      udpBasePort: await freePort('udp'),
      tcpBasePort: await freePort('tcp'),
    });
    assertListenersUnchanged(before, 'after initialize');

    await pool._restartWorker(0);
    assertListenersUnchanged(before, 'after an explicit restart');

    // Kill the worker process: mediasoup's workerDied() path, which never
    // removes its own listeners, followed by the pool's respawn.
    const deadPid = pool.workers[0].pid;
    const restarted = new Promise((resolve) => pool.once('workerRestarted', resolve));
    process.kill(deadPid, 'SIGKILL');
    await restarted;
    assert.notStrictEqual(pool.workers[0].pid, deadPid);
    assertListenersUnchanged(before, 'after a respawn');

    const livePid = pool.workers[0].pid;
    await pool.close();
    assert.ok(await waitGone(livePid, 3000), `worker ${livePid} still running after pool.close()`);
    assertListenersUnchanged(before, 'after close');
  });
});

describe('mediasoup-worker children do not outlive the Node parent', () => {
  // A parent that creates one worker, prints its pid, then ends as `how`.
  const PARENT = `
    const mediasoup = require('mediasoup');
    mediasoup.createWorker({ logLevel: 'error' }).then((w) => {
      process.stdout.write('PID ' + w.pid + '\\n');
      const how = process.argv[1];
      if (how === 'exit') setTimeout(() => process.exit(1), 50);
      else if (how === 'throw') setTimeout(() => { throw new Error('boom'); }, 50);
      else setInterval(() => {}, 1000); // wait to be killed
    });
  `;

  function startParent(how) {
    const child = spawn(process.execPath, ['-e', PARENT, how], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    const pid = new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d;
        const m = /PID (\d+)/.exec(buf);
        if (m) resolve(Number(m[1]));
      });
      child.once('exit', () => reject(new Error(`parent exited before printing a worker pid; stdout: ${buf}`)));
    });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    return { child, pid, exited };
  }

  for (const [how, label] of [
    ['exit', 'process.exit() with the worker still open (second signal, force-exit timer)'],
    ['throw', 'an uncaught exception with no handler'],
    ['sigkill', 'SIGKILL of the parent'],
  ]) {
    it(`after ${label}`, async (t) => {
      if (skipReason) return t.skip(skipReason);
      const p = startParent(how);
      t.after(() => { try { p.child.kill('SIGKILL'); } catch (_) { /* gone */ } });
      const workerPid = await p.pid;
      assert.ok(pidAlive(workerPid), 'worker running while the parent is');
      if (how === 'sigkill') p.child.kill('SIGKILL');
      await p.exited;
      const gone = await waitGone(workerPid, 3000);
      if (!gone) { try { process.kill(workerPid, 'SIGKILL'); } catch (_) { /* gone */ } }
      assert.ok(gone, `mediasoup-worker ${workerPid} still running 3 s after its parent ended (${how})`);
    });
  }
});
