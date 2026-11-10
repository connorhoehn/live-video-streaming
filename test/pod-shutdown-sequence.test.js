/**
 * Pod shutdown sequencing — src/cluster/lifecycle.js createShutdownController
 * (wired by src/server.js to SIGTERM / SIGINT / uncaughtException).
 *
 * Fakes for the app, transports, recordings and cluster; short timers.
 * Covers:
 *   - order: draining flag + worker respawns stopped → client notice →
 *     ownership release → wait for
 *     client transports and recordings → kernel release / signalLeaving →
 *     close stage sockets → app.shutdown() → exit(0)
 *   - the session wait is bounded by drainTimeoutMs
 *   - a second signal exits at once with code 1
 *   - the force-exit timer fires when app.shutdown() hangs
 *   - uncaughtException tears down under a force-exit timer
 *
 * Run: node --test test/pod-shutdown-sequence.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach } = require('node:test');
const lifecycle = require('../src/cluster/lifecycle');

const silentLogger = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeTransportManager(types) {
  const transports = new Map();
  types.forEach((type, i) => transports.set(`t${i}`, { type }));
  return { transports };
}

/**
 * Build a fake app whose dependencies record every step into `events`.
 * `sessionsLeaveAfterMs` drops the client transports (and the recording)
 * after that delay; null keeps them forever.
 */
function makeHarness({ sessionsLeaveAfterMs = 30, shutdownHangs = false } = {}) {
  const events = [];
  const tm = makeTransportManager(['producer', 'consumer', 'plain-recording']);
  let recordings = 1;
  if (sessionsLeaveAfterMs != null) {
    setTimeout(() => {
      tm.transports.delete('t0');
      tm.transports.delete('t1');
      events.push('sessions-left');
    }, sessionsLeaveAfterMs);
    setTimeout(() => {
      tm.transports.delete('t2');
      recordings = 0;
      events.push('recordings-finalized');
    }, sessionsLeaveAfterMs + 10);
  }
  const deps = {
    transportManager: tm,
    recordingManager: { activeCount: () => recordings },
    channelOwnership: {
      list: () => ['arn:a'],
      release: async () => { events.push('ownership-released'); },
    },
    channelRouter: { releaseAll: async () => { events.push('channel-router-released'); } },
    clusterAdapter: {
      cluster: { clusterManager: { signalLeaving: async () => { events.push('signal-leaving'); } } },
    },
    workerPool: { beginShutdown: () => { events.push('worker-respawn-stopped'); } },
  };
  const app = {
    getDependencies: () => deps,
    shutdown: () => {
      events.push('app-shutdown');
      return shutdownHangs ? new Promise(() => {}) : Promise.resolve();
    },
  };
  const exits = [];
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });
  const exit = (code) => { exits.push(code); events.push(`exit:${code}`); resolveExit(code); };
  return { events, deps, app, exits, exited, exit };
}

describe('createShutdownController — signal drain', () => {
  beforeEach(() => lifecycle._resetForTests());

  it('drains in order and exits 0', async () => {
    const h = makeHarness({ sessionsLeaveAfterMs: 40 });
    let drainingAtNotify = null;
    const ctl = lifecycle.createShutdownController({
      app: h.app,
      exit: h.exit,
      drainTimeoutMs: 2000,
      teardownBudgetMs: 2000,
      pollIntervalMs: 5,
      logger: silentLogger,
      notifyClients: () => { drainingAtNotify = lifecycle.isDraining(); h.events.push('notify'); },
      closeClientSockets: () => h.events.push('close-sockets'),
    });

    ctl.onSignal('SIGTERM');
    assert.strictEqual(lifecycle.isDraining(), true, 'draining flag must flip synchronously');
    assert.strictEqual(h.events[0], 'worker-respawn-stopped',
      'worker respawns must stop synchronously in the signal handler, before a worker that got the same signal can be healed');
    const code = await h.exited;

    assert.strictEqual(code, 0);
    assert.strictEqual(drainingAtNotify, true, 'clients are told to move only after the pod is draining');
    assert.deepStrictEqual(h.events, [
      'worker-respawn-stopped',
      'notify',
      'ownership-released',
      'channel-router-released',
      'sessions-left',
      'recordings-finalized',
      'signal-leaving',
      'close-sockets',
      'app-shutdown',
      'exit:0',
    ]);
  });

  it('bounds the session wait by drainTimeoutMs, then tears down', async () => {
    const h = makeHarness({ sessionsLeaveAfterMs: null });
    const ctl = lifecycle.createShutdownController({
      app: h.app, exit: h.exit, drainTimeoutMs: 60, teardownBudgetMs: 2000,
      pollIntervalMs: 5, logger: silentLogger,
    });
    const started = Date.now();
    ctl.onSignal('SIGTERM');
    await h.exited;
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 55, `waited for the drain budget (${elapsed}ms)`);
    assert.ok(elapsed < 1000, `did not wait past it (${elapsed}ms)`);
    assert.ok(h.events.indexOf('signal-leaving') < h.events.indexOf('app-shutdown'));
    assert.deepStrictEqual(h.exits, [0]);
  });

  it('a second signal exits immediately with code 1', async () => {
    const h = makeHarness({ sessionsLeaveAfterMs: null });
    const ctl = lifecycle.createShutdownController({
      app: h.app, exit: h.exit, drainTimeoutMs: 300, teardownBudgetMs: 300,
      pollIntervalMs: 5, logger: silentLogger,
    });
    ctl.onSignal('SIGINT');
    await sleep(20);
    ctl.onSignal('SIGINT');
    assert.deepStrictEqual(h.exits, [1]);
    assert.ok(!h.events.includes('app-shutdown'), 'teardown had not started');
  });

  it('a workerPool.beginShutdown() that throws does not stop the drain', async () => {
    const h = makeHarness({ sessionsLeaveAfterMs: 10 });
    h.deps.workerPool = { beginShutdown: () => { throw new Error('pool broken'); } };
    const ctl = lifecycle.createShutdownController({
      app: h.app, exit: h.exit, drainTimeoutMs: 500, teardownBudgetMs: 500,
      pollIntervalMs: 5, logger: silentLogger,
    });
    ctl.onSignal('SIGTERM');
    assert.strictEqual(await h.exited, 0);
    assert.ok(h.events.includes('app-shutdown'));
  });

  it('force-exits with code 1 when app.shutdown() hangs', async () => {
    const h = makeHarness({ sessionsLeaveAfterMs: 0, shutdownHangs: true });
    const ctl = lifecycle.createShutdownController({
      app: h.app, exit: h.exit, drainTimeoutMs: 50, teardownBudgetMs: 50,
      pollIntervalMs: 5, logger: silentLogger,
    });
    // The force-exit timer is unref'd (it must not hold a healthy process
    // open); keep the test's event loop alive while it runs.
    const keepAlive = setTimeout(() => {}, 2000);
    ctl.onSignal('SIGTERM');
    const code = await h.exited;
    clearTimeout(keepAlive);
    assert.strictEqual(code, 1);
    assert.ok(h.events.includes('app-shutdown'));
    assert.deepStrictEqual(h.exits, [1], 'exits exactly once');
  });
});

describe('createShutdownController — uncaught exception', () => {
  beforeEach(() => lifecycle._resetForTests());

  it('runs app.shutdown() and exits 1', async () => {
    const h = makeHarness();
    const ctl = lifecycle.createShutdownController({
      app: h.app, exit: h.exit, drainTimeoutMs: 1000, teardownBudgetMs: 1000, logger: silentLogger,
    });
    ctl.onFatal(new Error('boom'));
    const code = await h.exited;
    assert.strictEqual(code, 1);
    assert.strictEqual(lifecycle.isDraining(), true);
    assert.deepStrictEqual(h.events.filter((e) => !e.startsWith('sessions') && !e.startsWith('recordings')),
      ['worker-respawn-stopped', 'app-shutdown', 'exit:1']);
  });

  it('a wedged app.shutdown() is force-exited after teardownBudgetMs', async () => {
    const h = makeHarness({ shutdownHangs: true });
    const ctl = lifecycle.createShutdownController({
      app: h.app, exit: h.exit, drainTimeoutMs: 5000, teardownBudgetMs: 40, logger: silentLogger,
    });
    const keepAlive = setTimeout(() => {}, 2000);
    const started = Date.now();
    ctl.onFatal(new Error('boom'));
    const code = await h.exited;
    clearTimeout(keepAlive);
    assert.strictEqual(code, 1);
    assert.ok(Date.now() - started < 1000, 'forced well before the drain budget');
  });
});

describe('countClientTransports', () => {
  it('counts only WHIP/WHEP transports, not recording/HLS/tap legs', () => {
    const tm = makeTransportManager(['producer', 'consumer', 'plain-recording', 'plain-hls', 'plain-tap', 'pipe']);
    assert.strictEqual(lifecycle.countClientTransports(tm), 2);
    assert.strictEqual(lifecycle.countClientTransports(null), 0);
  });
});
