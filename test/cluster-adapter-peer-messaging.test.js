/**
 * Regression guard for ClusterAdapter.peerMessaging + peerDispatcher
 * (Phase F plumbing) — POST distributed-core v0.19.0 architecture.
 *
 * Background: in v0.18.x ClusterAdapter constructed its own PeerMessaging
 * because Cluster.create() only wired one in Raft mode. v0.19.0 retired
 * that workaround — Cluster.create() now constructs PeerMessaging
 * unconditionally and exposes it at `cluster.peer`. ClusterAdapter is a
 * thin pass-through.
 *
 * Verifies:
 *   - Both accessors return null before initialize() is called.
 *   - After initialize(), peerMessaging returns the cluster's built-in
 *     `peer` field (adapter does NOT construct one itself).
 *   - peerDispatcher is lazily constructed once and wraps that same
 *     PeerMessaging instance.
 *   - Accessor reads are idempotent (single dispatcher instance, same
 *     peer reference on every read).
 *   - shutdown() stops the dispatcher before the cluster — the cluster
 *     now owns PeerMessaging's lifecycle, so dispatcher must detach
 *     handlers first.
 *
 * Run with: node test/cluster-adapter-peer-messaging.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const peerDispatcherCtorCalls = [];
const peerDispatcherStoppedCount = [];

class FakePeerMessageDispatcher {
  constructor(opts) {
    peerDispatcherCtorCalls.push(opts);
  }
  handle() {}
  handleRequest() {}
  start() {}
  stop() { peerDispatcherStoppedCount.push(1); }
}

const fakeClusterPeer = { _id: 'fake-cluster-peer' };
let clusterStarted = false;
let clusterStopped = false;

function makeFakeCluster() {
  return {
    start: async () => { clusterStarted = true; },
    stop: async () => { clusterStopped = true; },
    router: { on: () => {} },
    pubsub: { subscribe: () => {}, publish: () => Promise.resolve() },
    registry: {},
    failureDetector: {},
    metrics: {},
    scope: () => ({}),
    lock: {},
    clusterManager: {},
    // dcore v0.19.0+: PeerMessaging is constructed by the Cluster facade
    // and exposed here. ClusterAdapter MUST read this rather than build
    // its own.
    peer: fakeClusterPeer,
  };
}

const dcoreStub = {
  // PeerMessaging is intentionally NOT exported on this stub. If the
  // adapter ever tries to construct one itself the require() of
  // distributed-core would still succeed (other exports present), but
  // `new PeerMessaging(...)` would throw — surfacing a regression to
  // the v0.18.x lazy-build pattern.
  PeerMessageDispatcher: FakePeerMessageDispatcher,
  Cluster: {
    create: async () => makeFakeCluster(),
  },
  FailureDetectorBridge: class { async start() {} async stop() {} },
  PlacementStrategy: class {
    updateNodeLoad() {}
    getCandidate() { return null; }
    getNodeLoad() { return 0; }
  },
  MetricsRegistry: class {
    counter() { return { inc: () => {} }; }
    gauge() { return { set: () => {} }; }
    histogram() { return { observe: () => {} }; }
  },
};

const Module = require('module');
const origLoad = Module._load;
// dcore v0.39+ exposes PeerMessageDispatcher via a subpath
// (`distributed-core/messaging/peer`); the bare root barrel still works
// historically. Intercept BOTH so the stub stays effective regardless of
// which import style the adapter uses.
Module._load = function patched(request, parent, ...rest) {
  if (request === 'distributed-core') return dcoreStub;
  if (request === 'distributed-core/messaging/peer') {
    return { PeerMessageDispatcher: dcoreStub.PeerMessageDispatcher };
  }
  if (request === 'distributed-core/cluster/locks') {
    return { ClusterLeaderElection: dcoreStub.ClusterLeaderElection || class {} };
  }
  return origLoad.call(this, request, parent, ...rest);
};

const adapterPath = path.resolve(__dirname, '../src/services/cluster-adapter.js');
delete require.cache[adapterPath];
const ClusterAdapter = require(adapterPath);

function reset() {
  peerDispatcherCtorCalls.length = 0;
  peerDispatcherStoppedCount.length = 0;
  clusterStarted = false;
  clusterStopped = false;
}

async function runTest(name, fn) {
  reset();
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function testNullBeforeInitialize() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  assert.strictEqual(adapter.peerMessaging, null);
  assert.strictEqual(adapter.peerDispatcher, null);
}

async function testAccessorsAfterInitialize() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  const pm = adapter.peerMessaging;
  assert.strictEqual(pm, fakeClusterPeer,
    'peerMessaging must be the cluster\'s built-in `peer` (v0.19.0+) — adapter must not construct its own');

  const pd = adapter.peerDispatcher;
  assert.ok(pd, 'peerDispatcher must be non-null after initialize');
  assert.strictEqual(peerDispatcherCtorCalls.length, 1, 'dispatcher constructed exactly once');
  assert.strictEqual(peerDispatcherCtorCalls[0].peerMessaging, pm,
    'dispatcher must wrap the SAME peerMessaging instance');
}

async function testAccessorIdempotent() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  const pm1 = adapter.peerMessaging;
  const pm2 = adapter.peerMessaging;
  assert.strictEqual(pm1, pm2, 'same peerMessaging instance returned on re-read');

  const pd1 = adapter.peerDispatcher;
  const pd2 = adapter.peerDispatcher;
  assert.strictEqual(pd1, pd2, 'same dispatcher instance returned on re-read');
  assert.strictEqual(peerDispatcherCtorCalls.length, 1, 'dispatcher constructor called exactly once');
}

async function testShutdownOrder() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  // touch dispatcher so it's lazily constructed before shutdown
  void adapter.peerDispatcher;

  const events = [];
  const dispatcher = adapter._peerDispatcher;
  assert.ok(dispatcher, '_peerDispatcher present after lazy access');
  const origDispatcherStop = dispatcher.stop.bind(dispatcher);
  dispatcher.stop = function() { events.push('peerDispatcher.stop'); origDispatcherStop(); };

  // Wrap the fake cluster's stop so we can observe ordering relative
  // to dispatcher.stop. The cluster owns peer.stop() since v0.19.0.
  const origClusterStop = adapter._cluster.stop;
  adapter._cluster.stop = async function() { events.push('cluster.stop'); return origClusterStop(); };

  await adapter.shutdown();

  const dispatcherIdx = events.indexOf('peerDispatcher.stop');
  const clusterIdx = events.indexOf('cluster.stop');
  assert.ok(dispatcherIdx !== -1, 'dispatcher.stop was invoked');
  assert.ok(clusterIdx !== -1, 'cluster.stop was invoked');
  assert.ok(dispatcherIdx < clusterIdx,
    'dispatcher.stop must precede cluster.stop — otherwise the cluster tears down PeerMessaging while the dispatcher still references it');

  assert.strictEqual(adapter._peerDispatcher, null, 'peerDispatcher reference cleared');
}

async function main() {
  console.log('\n=== ClusterAdapter peerMessaging + peerDispatcher (Phase F.0, dcore v0.19.0+) ===');
  const cases = [
    ['null before initialize()', testNullBeforeInitialize],
    ['accessors reuse cluster.peer after initialize()', testAccessorsAfterInitialize],
    ['accessors are idempotent (single instance)', testAccessorIdempotent],
    ['shutdown stops dispatcher before cluster (cluster owns peer lifecycle)', testShutdownOrder],
  ];
  const results = [];
  for (const [name, fn] of cases) {
    results.push(await runTest(name, fn));
  }
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
