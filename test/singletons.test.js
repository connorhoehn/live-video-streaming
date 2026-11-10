/**
 * SingletonManager unit tests.
 *
 * Drives the real `src/cluster/singletons.js` (no MockElection — the prior
 * version of this file mocked a ClusterLeaderElection class that no longer
 * exists). Backing primitive is the real `FencedLease` from
 * distributed-core (lane V1), wired through a FencedLeaseStore over an
 * in-memory Redis port (test/helpers/fake-lease-redis.js) injected through
 * `deps.leaseStore`. What this file covers is the SingletonManager wrapper:
 * candidate filtering, claim timer setup, worker lifecycle on win/loss,
 * the lease-lost deposed handler, the gauge wiring on both the
 * cluster-metrics path AND the dcore clusterAdapter.metrics path, and the
 * _buildRedisStore fallback chain.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// ── cluster-metrics stub: intercept `require('../observability/cluster-metrics')`
// BEFORE loading SingletonManager so its inline `require()` inside _updateGauge
// resolves to the spy. Each beforeEach resets the call log; afterEach restores
// the original module. We must capture the original BEFORE the first stub
// install in case the real module was already loaded by an earlier require.
const clusterMetricsPath = require.resolve('../src/observability/cluster-metrics');
let setElectionLeaderCalls = [];
let originalClusterMetricsEntry = null;

function installClusterMetricsStub() {
  if (originalClusterMetricsEntry === null) {
    originalClusterMetricsEntry = require.cache[clusterMetricsPath] || false;
  }
  require.cache[clusterMetricsPath] = {
    id: clusterMetricsPath,
    filename: clusterMetricsPath,
    loaded: true,
    exports: {
      setElectionLeader: (group, isLeader) =>
        setElectionLeaderCalls.push({ group, isLeader }),
    },
    children: [],
    paths: [],
  };
}

function restoreClusterMetrics() {
  if (originalClusterMetricsEntry === false) {
    delete require.cache[clusterMetricsPath];
  } else if (originalClusterMetricsEntry) {
    require.cache[clusterMetricsPath] = originalClusterMetricsEntry;
  }
}

const SingletonManager = require('../src/cluster/singletons');

// ── helpers ──────────────────────────────────────────────────────────

// Fenced lease store over an in-memory Redis port, shared by all
// SingletonManager instances inside one test so they actually contend for
// the same lock keys. `ops` records the lease scripts by key (ACQUIRE /
// RENEW / RELEASE); `setRenewBehavior('throw')` makes every renewal reject;
// `rows.delete(key)` drops a key as if its TTL had run out.
const { FakeLeaseRedis } = require('./helpers/fake-lease-redis');
const FencedLeaseStore = require('../src/cluster/FencedLeaseStore');

function makeFakeStore() {
  const redis = new FakeLeaseRedis();
  const ops = { tryClaim: [], renewIfOwner: [], releaseIfOwner: [] };
  let renewBehavior = 'ok'; // 'ok' | 'throw'
  const port = {
    async command(...args) {
      if (args[0] === 'EVAL') {
        const name = redis._scriptName(args[1]);
        const key = args[3];
        if (name === 'ACQUIRE') ops.tryClaim.push({ key, owner: args[5] });
        if (name === 'RENEW') {
          ops.renewIfOwner.push({ key, owner: args[3 + Number(args[2])] });
          if (renewBehavior === 'throw') throw new Error('lease lost (forced)');
        }
        if (name === 'RELEASE') ops.releaseIfOwner.push({ key, owner: args[4] });
      }
      return redis.command(...args);
    },
  };
  const store = new FencedLeaseStore({ redis: port });
  store.redis = port;
  store.fakeRedis = redis;
  store.ops = ops;
  store.rows = { delete: (key) => redis.expire(key), has: (key) => redis._get(key) != null };
  store.setRenewBehavior = (b) => { renewBehavior = b; };
  return store;
}

function makeWorker(name) {
  const state = {
    name,
    running: false,
    startCalls: 0,
    stopCalls: 0,
    startBehavior: 'ok', // 'ok' | 'throw' | 'throwSync'
    stopBehavior: 'ok',  // 'ok' | 'throw'
  };
  return {
    get name() { return state.name; },
    get running() { return state.running; },
    get startCalls() { return state.startCalls; },
    get stopCalls() { return state.stopCalls; },
    setStartBehavior(b) { state.startBehavior = b; },
    setStopBehavior(b) { state.stopBehavior = b; },
    async start() {
      state.startCalls++;
      if (state.startBehavior === 'throw') throw new Error(`${name}.start failed (test)`);
      state.running = true;
    },
    async stop() {
      state.stopCalls++;
      if (state.stopBehavior === 'throw') throw new Error(`${name}.stop failed (test)`);
      state.running = false;
    },
  };
}

function makeClusterAdapter(nodeId = 'unit-pod') {
  const gaugeCalls = [];
  const gaugeSetters = new Map();
  return {
    nodeId,
    gaugeCalls,
    metrics: {
      gauge(name, labels) {
        const key = `${name}|${JSON.stringify(labels || {})}`;
        if (!gaugeSetters.has(key)) {
          gaugeSetters.set(key, {
            set(value) { gaugeCalls.push({ name, labels, value }); },
          });
        }
        return gaugeSetters.get(key);
      },
    },
  };
}

// Wait until `predicate()` is true, polling at `intervalMs`. Used for
// settle-after-async-side-effect assertions (claim timer fires, heartbeat
// triggers deposed). Throws after `timeoutMs` so a stuck test fails fast
// instead of hanging the test runner.
async function waitFor(predicate, { timeoutMs = 500, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

// ── tests ────────────────────────────────────────────────────────────

describe('SingletonManager — constructor defaults', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('uses deps.nodeId when present', () => {
    const mgr = new SingletonManager({ nodeId: 'sfu-7' });
    assert.equal(mgr.nodeId, 'sfu-7');
  });

  it('falls back to clusterAdapter.nodeId when deps.nodeId missing', () => {
    const mgr = new SingletonManager({ clusterAdapter: { nodeId: 'adapter-pod' } });
    assert.equal(mgr.nodeId, 'adapter-pod');
  });

  it('falls back to pod-<pid> when no nodeId source available', () => {
    const mgr = new SingletonManager({});
    assert.match(mgr.nodeId, /^pod-\d+$/);
  });

  it('uses default ttlMs=15000 when not overridden', () => {
    const mgr = new SingletonManager({});
    assert.equal(mgr.ttlMs, 15000);
  });

  it('honors deps.ttlMs override', () => {
    const mgr = new SingletonManager({ ttlMs: 250 });
    assert.equal(mgr.ttlMs, 250);
  });

  it('starts with empty lease map and _started=false', () => {
    const mgr = new SingletonManager({});
    assert.equal(mgr._leases.size, 0);
    assert.equal(mgr._started, false);
    assert.equal(mgr.isLeader('anything'), false);
  });
});

describe('SingletonManager — start() candidate filtering + no-leaseStore fallback', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('is a no-op when no leaseStore + no channelRedis present', async () => {
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({ recordingGc });
    await mgr.start();
    assert.equal(mgr._started, false, 'should NOT mark started when store unavailable');
    assert.equal(recordingGc.startCalls, 0);
  });

  it('starts the claim loop when channelRedis is not connected yet (Redis down at boot)', async () => {
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      // A client whose commands fail, as while Redis is unreachable.
      channelRedis: { client: { sendCommand: async () => { throw new Error('ECONNREFUSED'); } }, connected: false },
      recordingGc,
    });
    await mgr.start();
    try {
      assert.equal(mgr._started, true, 'the claim loop runs so the pod can join once Redis is back');
      assert.ok(mgr._store instanceof FencedLeaseStore, 'store built on the (reconnecting) client');
      await new Promise((r) => setImmediate(r));
      assert.equal(recordingGc.startCalls, 0, 'no lease, no worker');
      assert.equal(mgr.isLeader('recording-gc'), false);
    } finally { await mgr.stop(); }
  });

  it('starts the claim loop with no store when channelRedis has no client yet', async () => {
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      channelRedis: { connected: false },
      recordingGc,
    });
    await mgr.start();
    try {
      assert.equal(mgr._started, true);
      assert.equal(mgr._store, null, 'built on the first tick that finds a client');
      assert.equal(recordingGc.startCalls, 0);
    } finally { await mgr.stop(); }
  });

  it('skips candidates whose worker dep is undefined', async () => {
    const store = makeFakeStore();
    // Provide recording-gc only. channel-reaper, cloudWatchExporter,
    // roomMembershipSweeper all undefined (default-flag-off state).
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store,
      recordingGc,
      nodeId: 'sfu-A',
      ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    assert.equal(mgr._leases.size, 1, 'only recording-gc lease created');
    assert.ok(mgr._leases.has('recording-gc'));
    assert.equal(mgr._leases.has('channel-reaper'), false);
    assert.equal(mgr._leases.has('metrics-aggregator'), false);
    assert.equal(mgr._leases.has('room-membership-sweeper'), false);
    await mgr.stop();
  });

  it('registers all four workers when each dep is provided', async () => {
    const store = makeFakeStore();
    const workers = {
      recordingGc: makeWorker('recording-gc'),
      channelReaper: makeWorker('channel-reaper'),
      cloudWatchExporter: makeWorker('metrics-aggregator'),
      roomMembershipSweeper: makeWorker('room-membership-sweeper'),
    };
    const mgr = new SingletonManager({
      leaseStore: store,
      ...workers,
      nodeId: 'sfu-Q',
      ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => Object.values(workers).every((w) => w.running));
    assert.equal(mgr._leases.size, 4);
    for (const g of ['recording-gc', 'channel-reaper', 'metrics-aggregator', 'room-membership-sweeper']) {
      assert.ok(mgr._leases.has(g), `expected lease for ${g}`);
    }
    await mgr.stop();
  });

  it('is idempotent on double-start (second call no-op)', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    const sizeAfterFirst = mgr._leases.size;
    await mgr.start();
    assert.equal(mgr._leases.size, sizeAfterFirst, 'no new leases on re-start');
    assert.equal(recordingGc.startCalls, 1, 'worker.start not called again');
    await mgr.stop();
  });

  it('registers an interval-based claim timer with .unref()', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    const entry = mgr._leases.get('recording-gc');
    assert.ok(entry.claimTimer, 'claimTimer registered');
    // node Timeout objects have `unref()` — by the time the test runs it has
    // already been called by SingletonManager.start, so the timer shouldn't
    // keep the event loop alive. Asserting the property exists and is a
    // function is sufficient.
    assert.equal(typeof entry.claimTimer.unref, 'function');
    await mgr.stop();
  });
});

describe('SingletonManager — claim semantics', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('winner starts worker, sets gauge=1, and isLeader() returns true', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const adapter = makeClusterAdapter('sfu-A');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A',
      clusterAdapter: adapter, ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    assert.equal(recordingGc.startCalls, 1);
    assert.equal(recordingGc.running, true);
    assert.equal(mgr.isLeader('recording-gc'), true);
    const lastCmCall = setElectionLeaderCalls
      .filter((c) => c.group === 'recording-gc')
      .pop();
    assert.deepEqual(lastCmCall, { group: 'recording-gc', isLeader: true });
    const adapterSet = adapter.gaugeCalls.filter(
      (c) => c.name === 'lvs_singleton_leader' && c.labels.group === 'recording-gc',
    );
    assert.equal(adapterSet.length, 1);
    assert.equal(adapterSet[0].value, 1);
    await mgr.stop();
  });

  it('loser does NOT start its worker and isLeader() returns false', async () => {
    const store = makeFakeStore();
    const winnerWorker = makeWorker('recording-gc');
    const loserWorker = makeWorker('recording-gc');
    const winner = new SingletonManager({
      leaseStore: store, recordingGc: winnerWorker, nodeId: 'sfu-W', ttlMs: 60_000,
    });
    const loser = new SingletonManager({
      leaseStore: store, recordingGc: loserWorker, nodeId: 'sfu-L', ttlMs: 60_000,
    });
    await winner.start();
    await waitFor(() => winnerWorker.running);
    await loser.start();
    // Give the loser a moment to attempt + lose.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(loserWorker.running, false);
    assert.equal(loserWorker.startCalls, 0);
    assert.equal(loser.isLeader('recording-gc'), false);
    await winner.stop();
    await loser.stop();
  });

  it('worker.start throw releases the lease + gauge stays at 0', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    recordingGc.setStartBehavior('throw');
    const adapter = makeClusterAdapter('sfu-A');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A',
      clusterAdapter: adapter, ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.startCalls > 0);
    // Worker.start threw → mgr.entry.running stays false → gauge not set to 1.
    assert.equal(recordingGc.running, false);
    const adapterPositiveSets = adapter.gaugeCalls.filter(
      (c) => c.name === 'lvs_singleton_leader' && c.labels.group === 'recording-gc' && c.value === 1,
    );
    assert.equal(adapterPositiveSets.length, 0, 'gauge must not have been set to 1');
    const cmPositiveSets = setElectionLeaderCalls.filter(
      (c) => c.group === 'recording-gc' && c.isLeader === true,
    );
    assert.equal(cmPositiveSets.length, 0);
    // Lease was released (releaseIfOwner called).
    assert.ok(
      store.ops.releaseIfOwner.some((c) => c.key === 'recording-gc'),
      'releaseIfOwner must have been called after worker.start throw',
    );
    await mgr.stop();
  });

  it('claim is idempotent — re-entrant _claim while already leader is a no-op', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    const startCallsAfterFirst = recordingGc.startCalls;
    // Manually re-enter _claim a few times — the live-lease short-circuit
    // means none of these should re-call worker.start.
    await mgr._claim('recording-gc');
    await mgr._claim('recording-gc');
    await mgr._claim('recording-gc');
    assert.equal(recordingGc.startCalls, startCallsAfterFirst);
    await mgr.stop();
  });

  it('after winner stops, a runner-up SingletonManager can claim on next tick', async () => {
    const store = makeFakeStore();
    const winnerWorker = makeWorker('recording-gc');
    const loserWorker = makeWorker('recording-gc');
    const winner = new SingletonManager({
      leaseStore: store, recordingGc: winnerWorker, nodeId: 'sfu-W', ttlMs: 200,
    });
    const loser = new SingletonManager({
      leaseStore: store, recordingGc: loserWorker, nodeId: 'sfu-L', ttlMs: 200,
    });
    await winner.start();
    await waitFor(() => winnerWorker.running);
    await loser.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(loserWorker.running, false, 'loser blocked initially');
    // Winner releases. Loser's claim timer ticks at ttlMs/3 ≈ 66ms.
    await winner.stop();
    await waitFor(() => loserWorker.running, { timeoutMs: 800 });
    assert.equal(loserWorker.running, true);
    assert.equal(loser.isLeader('recording-gc'), true);
    await loser.stop();
  });

  it('multiple groups elect independently — winning recording-gc does not affect channel-reaper', async () => {
    const store = makeFakeStore();
    const a = makeWorker('recording-gc');
    const b = makeWorker('channel-reaper');
    const cMetrics = makeWorker('metrics-aggregator');
    const mgr = new SingletonManager({
      leaseStore: store,
      recordingGc: a,
      channelReaper: b,
      cloudWatchExporter: cMetrics,
      nodeId: 'sfu-A',
      ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => a.running && b.running && cMetrics.running);
    assert.equal(mgr.isLeader('recording-gc'), true);
    assert.equal(mgr.isLeader('channel-reaper'), true);
    assert.equal(mgr.isLeader('metrics-aggregator'), true);
    assert.equal(mgr.isLeader('room-membership-sweeper'), false, 'no lease → not leader');
    await mgr.stop();
  });
});

describe('SingletonManager — deposed handler (_handleDeposed)', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('stops the worker + sets gauge to 0 when called while running', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const adapter = makeClusterAdapter('sfu-A');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A',
      clusterAdapter: adapter, ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    setElectionLeaderCalls = [];
    adapter.gaugeCalls.length = 0;
    await mgr._handleDeposed('recording-gc');
    assert.equal(recordingGc.running, false);
    assert.equal(recordingGc.stopCalls, 1);
    const cmZero = setElectionLeaderCalls.find((c) => c.group === 'recording-gc');
    assert.deepEqual(cmZero, { group: 'recording-gc', isLeader: false });
    const adapterZero = adapter.gaugeCalls.find(
      (c) => c.name === 'lvs_singleton_leader' && c.labels.group === 'recording-gc',
    );
    assert.equal(adapterZero.value, 0);
    await mgr.stop();
  });

  it('is a no-op when called for a group that was never running', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    // Force entry.running=false to simulate a deposed event arriving twice.
    mgr._leases.get('recording-gc').running = false;
    const stopsBefore = recordingGc.stopCalls;
    await mgr._handleDeposed('recording-gc');
    assert.equal(recordingGc.stopCalls, stopsBefore, 'second deposed must not re-stop');
    await mgr.stop();
  });

  it('is a no-op when called for an unknown groupId', async () => {
    const mgr = new SingletonManager({ leaseStore: makeFakeStore() });
    await mgr._handleDeposed('not-a-real-group');
    // No throw, no crash.
  });

  it('swallows worker.stop throws (does not propagate)', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    recordingGc.setStopBehavior('throw');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    // Must not throw.
    await mgr._handleDeposed('recording-gc');
    assert.equal(recordingGc.stopCalls, 1);
    // Even though worker.stop threw, the manager cleared entry.running and
    // set the gauge to 0 — the lease has gone away from our perspective.
    assert.equal(mgr._leases.get('recording-gc').running, false);
    await mgr.stop();
  });

  it('triggers on real heartbeat failure (renewal rejects → lease fences)', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    // FencedLease's floor is 300ms; renewals every 100ms.
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 300,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    // Flip the store into renewal-failure mode AFTER the initial claim succeeded.
    store.setRenewBehavior('throw');
    // Next renewal (≤100ms) rejects → lease fences → deposed handler stops the worker.
    await waitFor(() => recordingGc.stopCalls > 0, { timeoutMs: 1000 });
    assert.equal(recordingGc.running, false);
    await mgr.stop();
  });
});

describe('SingletonManager — stop()', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('is a no-op when never started', async () => {
    const mgr = new SingletonManager({});
    await mgr.stop(); // must not throw
    assert.equal(mgr._started, false);
  });

  it('clears claim timers, stops running workers, releases lock, sets gauge to 0', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const channelReaper = makeWorker('channel-reaper');
    const adapter = makeClusterAdapter('sfu-A');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, channelReaper,
      nodeId: 'sfu-A', clusterAdapter: adapter, ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running && channelReaper.running);
    setElectionLeaderCalls = [];
    adapter.gaugeCalls.length = 0;
    await mgr.stop();
    assert.equal(recordingGc.running, false);
    assert.equal(channelReaper.running, false);
    assert.equal(recordingGc.stopCalls, 1);
    assert.equal(channelReaper.stopCalls, 1);
    assert.equal(mgr._started, false);
    assert.equal(mgr._leases.size, 0);
    // Gauge zeroed for every group.
    const zeroedGroups = new Set(
      setElectionLeaderCalls.filter((c) => c.isLeader === false).map((c) => c.group),
    );
    assert.ok(zeroedGroups.has('recording-gc'));
    assert.ok(zeroedGroups.has('channel-reaper'));
    const adapterZeroed = adapter.gaugeCalls
      .filter((c) => c.name === 'lvs_singleton_leader' && c.value === 0)
      .map((c) => c.labels.group);
    assert.ok(adapterZeroed.includes('recording-gc'));
    assert.ok(adapterZeroed.includes('channel-reaper'));
    // releaseIfOwner was called.
    const releasedKeys = new Set(store.ops.releaseIfOwner.map((c) => c.key));
    assert.ok(releasedKeys.has('recording-gc'));
    assert.ok(releasedKeys.has('channel-reaper'));
  });

  it('skips worker.stop for groups whose worker never ran (lost the election)', async () => {
    const store = makeFakeStore();
    const winnerWorker = makeWorker('recording-gc');
    const loserWorker = makeWorker('recording-gc');
    const winner = new SingletonManager({
      leaseStore: store, recordingGc: winnerWorker, nodeId: 'sfu-W', ttlMs: 60_000,
    });
    const loser = new SingletonManager({
      leaseStore: store, recordingGc: loserWorker, nodeId: 'sfu-L', ttlMs: 60_000,
    });
    await winner.start();
    await waitFor(() => winnerWorker.running);
    await loser.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(loserWorker.running, false);
    await loser.stop();
    assert.equal(loserWorker.stopCalls, 0, 'must not call stop on a worker that never started');
    await winner.stop();
  });

  it('swallows worker.stop throws during shutdown', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    recordingGc.setStopBehavior('throw');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    await mgr.stop(); // must not throw
    assert.equal(recordingGc.stopCalls, 1);
    assert.equal(mgr._started, false);
  });
});

describe('SingletonManager — isLeader()', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('returns false for an unknown groupId before start()', () => {
    const mgr = new SingletonManager({});
    assert.equal(mgr.isLeader('recording-gc'), false);
    assert.equal(mgr.isLeader('made-up-group'), false);
  });

  it('returns false for a known group while losing the election', async () => {
    const store = makeFakeStore();
    const winnerWorker = makeWorker('recording-gc');
    const loserWorker = makeWorker('recording-gc');
    const winner = new SingletonManager({
      leaseStore: store, recordingGc: winnerWorker, nodeId: 'sfu-W', ttlMs: 60_000,
    });
    const loser = new SingletonManager({
      leaseStore: store, recordingGc: loserWorker, nodeId: 'sfu-L', ttlMs: 60_000,
    });
    await winner.start();
    await waitFor(() => winnerWorker.running);
    await loser.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(loser.isLeader('recording-gc'), false);
    assert.equal(winner.isLeader('recording-gc'), true);
    await winner.stop();
    await loser.stop();
  });
});

describe('SingletonManager — _buildRedisStore fallback chain', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('returns null when channelRedis is absent', () => {
    const mgr = new SingletonManager({});
    assert.equal(mgr._buildRedisStore(), null);
  });

  it('returns null when channelRedis.client is missing', () => {
    const mgr = new SingletonManager({
      channelRedis: { connected: true /* client missing */ },
    });
    assert.equal(mgr._buildRedisStore(), null);
  });

  it('builds the store when channelRedis.connected is false (the client reconnects on its own)', () => {
    const mgr = new SingletonManager({
      channelRedis: { client: { sendCommand: async () => null }, connected: false },
    });
    assert.ok(mgr._buildRedisStore() instanceof FencedLeaseStore);
  });

  it('returns a FencedLeaseStore when channelRedis is healthy', () => {
    const mgr = new SingletonManager({
      channelRedis: { client: { sendCommand: async () => null }, connected: true },
    });
    const store = mgr._buildRedisStore();
    assert.ok(store instanceof FencedLeaseStore, 'must build a fenced lease store');
    assert.equal(store.keyPrefix, 'singleton:');
    assert.equal(typeof store.acquire, 'function');
    assert.equal(typeof store.read, 'function');
    assert.equal(typeof store.releaseIfOwner, 'function');
  });
});

describe('SingletonManager — gauge wiring resiliency', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('does not throw when cluster-metrics import fails (try/catch around require)', async () => {
    // Replace the cache entry's exports with one that throws on access — the
    // singletons.js _updateGauge wraps the require in try/catch, so the
    // claim path must still succeed.
    require.cache[clusterMetricsPath] = {
      id: clusterMetricsPath,
      filename: clusterMetricsPath,
      loaded: true,
      exports: {
        setElectionLeader() { throw new Error('observability broken (test)'); },
      },
      children: [],
      paths: [],
    };
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    assert.equal(recordingGc.running, true, 'claim must succeed even when gauge throws');
    await mgr.stop();
  });

  it('does not throw when clusterAdapter is absent (gauge call is gated)', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
      // no clusterAdapter — _updateGauge must skip the dcore metrics path.
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    await mgr.stop();
  });

  it('does not throw when clusterAdapter.metrics is missing', async () => {
    const store = makeFakeStore();
    const recordingGc = makeWorker('recording-gc');
    const mgr = new SingletonManager({
      leaseStore: store, recordingGc, nodeId: 'sfu-A', ttlMs: 60_000,
      clusterAdapter: { nodeId: 'sfu-A' /* no .metrics */ },
    });
    await mgr.start();
    await waitFor(() => recordingGc.running);
    await mgr.stop();
  });
});

// SIGKILL-takeover chaos: prove a peer claims the lease within ttlMs
// when the holder's renewal mechanism stops (process death, partition,
// long GC pause). Since RECORDING_GC_ENABLED now defaults true, this
// election is load-bearing for data correctness — a stuck lease past
// ttlMs would leave the GC stopped cluster-wide. Test simulates the
// holder's death via two paths so a regression in either the
// timeout-expiry codepath OR the renew-fail codepath is caught.
describe('SingletonManager — SIGKILL-takeover chaos', () => {
  beforeEach(() => { setElectionLeaderCalls = []; installClusterMetricsStub(); });
  afterEach(() => { restoreClusterMetrics(); });

  it('peer takes over within ttlMs when the holder is SIGKILL\'d (lease expires unrenewed)', async () => {
    // SIGKILL means: holder's local code stops executing immediately.
    // No graceful release, no worker.stop. From Redis's perspective the
    // renewals just stop coming and the key expires. We simulate that by
    // stopping A's claim timer and its lease's renewal timer (fence()
    // stops timers WITHOUT deleting the key), then expiring the key as
    // its TTL would. The peer's claim timer then sees the empty key and
    // wins — with a strictly larger fencing token.
    const store = makeFakeStore();
    const gcA = makeWorker('recording-gc');
    const gcB = makeWorker('recording-gc');
    const ttlMs = 300;
    const a = new SingletonManager({
      leaseStore: store, recordingGc: gcA, nodeId: 'sfu-A', ttlMs,
    });
    const b = new SingletonManager({
      leaseStore: store, recordingGc: gcB, nodeId: 'sfu-B', ttlMs,
    });
    await a.start();
    await waitFor(() => gcA.running);
    await b.start();
    // B loses the initial race — gcB stays at startCalls=0.
    await new Promise((r) => setTimeout(r, ttlMs / 2));
    assert.equal(gcB.startCalls, 0, 'B must lose the initial claim');
    assert.equal(gcA.running, true);
    const tokenA = a._leases.get('recording-gc').token;

    // ── SIGKILL A ─────────────────────────────────────────────────────
    const entry = a._leases.get('recording-gc');
    if (entry.claimTimer) {
      clearInterval(entry.claimTimer);
      entry.claimTimer = null;
    }
    // Dead process: its renewals stop, nothing else of it runs (detach
    // the lease from A's entry first so no deposed handler fires).
    const deadLease = entry.lease;
    entry.lease = null;
    deadLease.fence('manual', 'process killed (test)');
    // The key's TTL runs out.
    store.rows.delete('recording-gc');

    // B's claim timer fires at ttlMs/3 cadence.
    const sigkillAt = Date.now();
    await waitFor(() => gcB.running, { timeoutMs: ttlMs + 100 });
    const elapsed = Date.now() - sigkillAt;
    assert.ok(elapsed <= ttlMs,
      `peer takeover must complete within ttlMs (~${ttlMs}ms); took ${elapsed}ms`);
    assert.equal(gcB.startCalls, 1);
    assert.equal(b.isLeader('recording-gc'), true);
    assert.ok(b._leases.get('recording-gc').token > tokenA, 'takeover carries a larger fencing token');
    // A's worker stays "running" in the simulation because we never
    // delivered a deposed signal — same as a real SIGKILL'd process.
    assert.equal(gcA.running, true, 'killed A appears still-running locally (no deposed signal)');

    await a.stop();
    await b.stop();
  });

  it('peer does NOT prematurely take over while the holder still renews', async () => {
    // Negative test for the chaos suite — guards against a class of
    // regression where a flap in the takeover logic causes B to claim
    // mid-flight. While A's renewals are succeeding, B's claim must
    // continue to lose. Without this guard, we couldn't tell if the
    // takeover test was passing because of real correctness or because
    // both pods happen to be running the worker (the original
    // split-brain bug class).
    const store = makeFakeStore();
    const gcA = makeWorker('recording-gc');
    const gcB = makeWorker('recording-gc');
    const ttlMs = 300;
    const a = new SingletonManager({
      leaseStore: store, recordingGc: gcA, nodeId: 'sfu-A', ttlMs,
    });
    const b = new SingletonManager({
      leaseStore: store, recordingGc: gcB, nodeId: 'sfu-B', ttlMs,
    });
    await a.start();
    await waitFor(() => gcA.running);
    await b.start();
    // Wait several full ttlMs windows. B must NEVER acquire while A is
    // renewing successfully.
    await new Promise((r) => setTimeout(r, ttlMs * 4));
    assert.equal(gcA.running, true);
    assert.equal(gcB.running, false);
    assert.equal(gcB.startCalls, 0);
    assert.equal(a.isLeader('recording-gc'), true);
    assert.equal(b.isLeader('recording-gc'), false);
    await a.stop();
    await b.stop();
  });
});
