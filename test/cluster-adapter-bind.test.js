/**
 * Regression guard for the ClusterAdapter bind-address fix.
 *
 * Without this, distributed-core's createTransport defaults `address` to
 * '127.0.0.1' (DEFAULT_NODE_OPTIONS.address — the docstring on
 * ClusterTransportConfig claims '0.0.0.0' but the code disagrees). In k8s
 * pods cannot reach each other on 127.0.0.1, so cluster gossip stays
 * singleton and cross-pod pubsub silently fails. This caused a multi-hour
 * dcore-mode flip debugging session in 2026-05.
 *
 * The fix: ClusterAdapter must pass `address: '0.0.0.0'` + `announceAddress`
 * from POD_IP/HOST env. This test verifies the Cluster.create call receives
 * those fields.
 *
 * Run with: node test/cluster-adapter-bind.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

// Mock distributed-core's Cluster.create — capture the config it receives
let capturedConfig = null;

const dcoreStub = {
  Cluster: {
    create: async (cfg) => {
      capturedConfig = cfg;
      return {
        start: async () => {},
        router: { on: () => {} },
        pubsub: { subscribe: () => {}, publish: () => Promise.resolve() },
        registry: {},
        failureDetector: {},
        metrics: {},
        scope: () => ({}),
        lock: {},
      };
    },
  },
  FailureDetectorBridge: class { async start() {} },
  PlacementStrategy: class {
    updateNodeLoad() {}
    getCandidate() { return null; }
  },
  MetricsRegistry: class {
    counter() { return { inc: () => {} }; }
    gauge() { return { set: () => {} }; }
    histogram() { return { observe: () => {} }; }
  },
};

// Stub the distributed-core require — must happen BEFORE we require the adapter.
const Module = require('module');
const origResolve = Module._resolve_filename || Module._resolveFilename;
const origLoad = Module._load;
Module._load = function patched(request, parent, ...rest) {
  if (request === 'distributed-core') return dcoreStub;
  return origLoad.call(this, request, parent, ...rest);
};

// Clear adapter from cache so the stub takes effect.
const adapterPath = path.resolve(__dirname, '../src/services/cluster-adapter.js');
delete require.cache[adapterPath];

const ClusterAdapter = require(adapterPath);

function runTest(name, fn) {
  return (async () => {
    capturedConfig = null;
    try {
      await fn();
      console.log(`PASS  ${name}`);
      return true;
    } catch (err) {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      return false;
    }
  })();
}

async function testListenAddressDefaultsZeroZero() {
  delete process.env.CLUSTER_LISTEN_ADDRESS;
  delete process.env.POD_IP;
  delete process.env.HOST;
  delete process.env.CLUSTER_ANNOUNCE_ADDRESS;
  const adapter = new ClusterAdapter('test-node-1', { clusterPort: 4101 });
  await adapter.initialize();
  assert.ok(capturedConfig, 'Cluster.create should have been called');
  assert.strictEqual(
    capturedConfig.transport.address,
    '0.0.0.0',
    'transport.address must default to 0.0.0.0 (not dcore default 127.0.0.1)'
  );
}

async function testAnnounceAddressFromPodIp() {
  process.env.POD_IP = '10.42.0.99';
  delete process.env.CLUSTER_ANNOUNCE_ADDRESS;
  delete process.env.HOST;
  const adapter = new ClusterAdapter('test-node-2', { clusterPort: 4101 });
  await adapter.initialize();
  assert.strictEqual(
    capturedConfig.transport.announceAddress,
    '10.42.0.99',
    'announceAddress must come from POD_IP env'
  );
  delete process.env.POD_IP;
}

async function testAnnounceAddressEnvOverride() {
  process.env.CLUSTER_ANNOUNCE_ADDRESS = 'sfu-1.cluster.local';
  process.env.POD_IP = '10.42.0.99'; // POD_IP set but env override wins
  const adapter = new ClusterAdapter('test-node-3', { clusterPort: 4101 });
  await adapter.initialize();
  assert.strictEqual(
    capturedConfig.transport.announceAddress,
    'sfu-1.cluster.local',
    'CLUSTER_ANNOUNCE_ADDRESS env must override POD_IP'
  );
  delete process.env.CLUSTER_ANNOUNCE_ADDRESS;
  delete process.env.POD_IP;
}

async function testListenAddressEnvOverride() {
  process.env.CLUSTER_LISTEN_ADDRESS = '::';
  const adapter = new ClusterAdapter('test-node-4', { clusterPort: 4101 });
  await adapter.initialize();
  assert.strictEqual(
    capturedConfig.transport.address,
    '::',
    'CLUSTER_LISTEN_ADDRESS env must override default'
  );
  delete process.env.CLUSTER_LISTEN_ADDRESS;
}

async function testSeedNodesForwarded() {
  const seeds = ['sfu-0.sfu:4101', 'sfu-1.sfu:4101', 'sfu-2.sfu:4101'];
  const adapter = new ClusterAdapter('test-node-5', { clusterPort: 4101, seedNodes: seeds });
  await adapter.initialize();
  assert.deepStrictEqual(capturedConfig.transport.seedNodes, seeds);
}

async function testTransportPortPropagation() {
  const adapter = new ClusterAdapter('test-node-6', { clusterPort: 4103 });
  await adapter.initialize();
  assert.strictEqual(capturedConfig.transport.port, 4103);
  assert.strictEqual(capturedConfig.transport.type, 'tcp');
}

async function main() {
  console.log('\n=== cluster-adapter bind address ===');
  // Tests must run sequentially — they all check capturedConfig (a shared
  // module-scope global) and would race in parallel.
  const cases = [
    ['listen address defaults to 0.0.0.0 (not 127.0.0.1)', testListenAddressDefaultsZeroZero],
    ['announce address comes from POD_IP', testAnnounceAddressFromPodIp],
    ['CLUSTER_ANNOUNCE_ADDRESS env overrides POD_IP', testAnnounceAddressEnvOverride],
    ['CLUSTER_LISTEN_ADDRESS env overrides default', testListenAddressEnvOverride],
    ['seed nodes pass through to transport', testSeedNodesForwarded],
    ['cluster port + transport type pass through', testTransportPortPropagation],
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
