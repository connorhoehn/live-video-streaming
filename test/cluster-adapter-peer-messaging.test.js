/**
 * Regression guard for ClusterAdapter.peerMessaging + peerDispatcher
 * (Phase F plumbing).
 *
 * Verifies:
 *   - Both accessors return null before initialize() is called.
 *   - After initialize(), they construct PeerMessaging and PeerMessageDispatcher
 *     using the cluster's clusterManager.getTransport() — NOT distributed-core's
 *     internal cluster.peer (which is null in our 'crdt' registry config).
 *   - peerMessaging is started exactly once (idempotent lazy).
 *   - shutdown() stops the dispatcher first, then peerMessaging, then bridge,
 *     then cluster.
 *
 * Run with: node test/cluster-adapter-peer-messaging.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const peerMessagingCtorCalls = [];
const peerDispatcherCtorCalls = [];
const peerMessagingStartedCount = [];
const peerMessagingStoppedCount = [];
const peerDispatcherStoppedCount = [];

class FakePeerMessaging {
  constructor(nodeId, transport, clusterManager) {
    peerMessagingCtorCalls.push({ nodeId, transport, clusterManager });
    this._started = false;
  }
  start() { this._started = true; peerMessagingStartedCount.push(1); }
  stop() { this._started = false; peerMessagingStoppedCount.push(1); }
}

class FakePeerMessageDispatcher {
  constructor(opts) {
    peerDispatcherCtorCalls.push(opts);
  }
  handle() {}
  handleRequest() {}
  start() {}
  stop() { peerDispatcherStoppedCount.push(1); }
}

let clusterCreated = false;
let clusterStopped = false;
const fakeTransport = { _id: 'fake-transport' };
const fakeClusterManager = {
  getTransport: () => fakeTransport,
};

const dcoreStub = {
  PeerMessaging: FakePeerMessaging,
  PeerMessageDispatcher: FakePeerMessageDispatcher,
  Cluster: {
    create: async () => ({
      start: async () => { clusterCreated = true; },
      stop: async () => { clusterStopped = true; },
      router: { on: () => {} },
      pubsub: { subscribe: () => {}, publish: () => Promise.resolve() },
      registry: {},
      failureDetector: {},
      metrics: {},
      scope: () => ({}),
      lock: {},
      clusterManager: fakeClusterManager,
    }),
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
Module._load = function patched(request, parent, ...rest) {
  if (request === 'distributed-core') return dcoreStub;
  return origLoad.call(this, request, parent, ...rest);
};

const adapterPath = path.resolve(__dirname, '../src/services/cluster-adapter.js');
delete require.cache[adapterPath];
const ClusterAdapter = require(adapterPath);

function reset() {
  peerMessagingCtorCalls.length = 0;
  peerDispatcherCtorCalls.length = 0;
  peerMessagingStartedCount.length = 0;
  peerMessagingStoppedCount.length = 0;
  peerDispatcherStoppedCount.length = 0;
  clusterCreated = false;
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

async function testLazyConstruction() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  const pm = adapter.peerMessaging;
  assert.ok(pm, 'peerMessaging must be constructed after initialize');
  assert.strictEqual(peerMessagingCtorCalls.length, 1);
  assert.strictEqual(peerMessagingCtorCalls[0].nodeId, 'sfu-0');
  assert.strictEqual(peerMessagingCtorCalls[0].transport, fakeTransport);
  assert.strictEqual(peerMessagingCtorCalls[0].clusterManager, fakeClusterManager);
  assert.strictEqual(peerMessagingStartedCount.length, 1, 'started exactly once');

  const pd = adapter.peerDispatcher;
  assert.ok(pd);
  assert.strictEqual(peerDispatcherCtorCalls.length, 1);
  assert.strictEqual(peerDispatcherCtorCalls[0].peerMessaging, pm,
    'dispatcher must wrap the SAME peerMessaging instance');
}

async function testAccessorIdempotent() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  const pm1 = adapter.peerMessaging;
  const pm2 = adapter.peerMessaging;
  assert.strictEqual(pm1, pm2, 'same instance returned on second access');
  assert.strictEqual(peerMessagingCtorCalls.length, 1, 'constructor called exactly once');
  assert.strictEqual(peerMessagingStartedCount.length, 1, 'started exactly once');

  const pd1 = adapter.peerDispatcher;
  const pd2 = adapter.peerDispatcher;
  assert.strictEqual(pd1, pd2);
  assert.strictEqual(peerDispatcherCtorCalls.length, 1);
}

async function testShutdownOrder() {
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  // touch both so they're constructed
  void adapter.peerDispatcher;

  const events = [];
  // Re-instrument the underlying fakes to track call order across types.
  const origPmStop = adapter._peerMessaging.stop.bind(adapter._peerMessaging);
  adapter._peerMessaging.stop = function() { events.push('peerMessaging.stop'); origPmStop(); };
  const origPdStop = adapter._peerDispatcher.stop.bind(adapter._peerDispatcher);
  adapter._peerDispatcher.stop = function() { events.push('peerDispatcher.stop'); origPdStop(); };

  await adapter.shutdown();

  assert.strictEqual(events[0], 'peerDispatcher.stop',
    'dispatcher must stop first (handlers detach before pending requests reject)');
  assert.strictEqual(events[1], 'peerMessaging.stop',
    'peerMessaging stops second');
  assert.strictEqual(adapter._peerMessaging, null, 'peerMessaging reference cleared');
  assert.strictEqual(adapter._peerDispatcher, null, 'peerDispatcher reference cleared');
}

async function main() {
  console.log('\n=== ClusterAdapter peerMessaging + peerDispatcher (Phase F.0) ===');
  const cases = [
    ['null before initialize()', testNullBeforeInitialize],
    ['lazy-constructed after initialize() — uses ClusterManager.getTransport()', testLazyConstruction],
    ['accessors are idempotent (single instance)', testAccessorIdempotent],
    ['shutdown stops dispatcher first, then peerMessaging', testShutdownOrder],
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
