/**
 * Regression guard for ClusterAdapter.getAliveNodes() shape — defect 2b.
 *
 * The previous implementation read `info.address` and `info.port` from
 * MembershipEntry. Those fields don't exist on NodeInfo (the real
 * fields are at `info.metadata.address` / `info.metadata.port`), so they
 * always resolved to `undefined`. The fallbacks then made every peer's
 * `host` resolve to `process.env.POD_IP` — the LOCAL pod's IP — because
 * that env var is per-pod, not per-peer.
 *
 * Result in dcore mode: MeshPipeManager.fanOutProducer would HTTP-POST
 * mesh-pipe RPCs to the local pod's own IP, never reaching peers. Cross-
 * pod fan-out silently failed. See .agent/DCORE-FLIP-FINDINGS-2026-05-12.md
 * defect 2b.
 *
 * Additional concern: `info.metadata.port` is the GOSSIP TCP port (4101),
 * not the HTTP API port (3001) that mesh-pipe endpoints listen on. Using
 * `info.metadata.port` directly would route POSTs to the gossip listener
 * which doesn't speak HTTP. The fix uses process.env.PORT for the HTTP
 * API port instead.
 *
 * Run with: node test/cluster-adapter-getalivenodes.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

// Mock distributed-core's Cluster.create — control what getMembership returns.
let mockMembership = new Map();

const dcoreStub = {
  Cluster: {
    create: async () => ({
      start: async () => {},
      router: { on: () => {} },
      pubsub: { subscribe: () => {}, publish: () => Promise.resolve() },
      registry: {},
      failureDetector: {},
      metrics: {},
      scope: () => ({}),
      lock: {},
      clusterManager: {
        getMembership: () => mockMembership,
      },
    }),
  },
  FailureDetectorBridge: class { async start() {} },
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

function runTest(name, fn) {
  return (async () => {
    mockMembership = new Map();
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

function membershipEntry(id, addr, gossipPort, status = 'ALIVE') {
  return {
    id,
    status,
    lastSeen: Date.now(),
    version: 1,
    metadata: { address: addr, port: gossipPort, role: 'node' },
    lastUpdated: Date.now(),
  };
}

async function testPeerHostFromMetadataAddress() {
  // The crucial test: peer hosts come from metadata.address, NOT POD_IP.
  process.env.POD_IP = '10.0.0.1';   // local pod
  process.env.PORT = '3001';
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  mockMembership = new Map([
    ['sfu-0', membershipEntry('sfu-0', '10.0.0.1', 4101)],
    ['sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101)],
    ['sfu-2', membershipEntry('sfu-2', '10.0.0.3', 4101)],
  ]);

  const alive = adapter.getAliveNodes();
  const sfu1 = alive.find(n => n.id === 'sfu-1');
  const sfu2 = alive.find(n => n.id === 'sfu-2');
  assert.ok(sfu1, 'sfu-1 should be in alive list');
  assert.ok(sfu2, 'sfu-2 should be in alive list');
  assert.strictEqual(sfu1.host, '10.0.0.2', 'sfu-1 host must come from metadata.address (10.0.0.2), NOT local POD_IP');
  assert.strictEqual(sfu2.host, '10.0.0.3', 'sfu-2 host must come from metadata.address (10.0.0.3), NOT local POD_IP');
  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function testPortIsHttpApiNotGossip() {
  // metadata.port is the gossip TCP port (4101). getAliveNodes must NOT
  // return that — the consumer needs the HTTP API port (3001 by default).
  process.env.POD_IP = '10.0.0.1';
  process.env.PORT = '3001';
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  mockMembership = new Map([
    ['sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101)],  // gossip on 4101
  ]);

  const alive = adapter.getAliveNodes();
  const sfu1 = alive.find(n => n.id === 'sfu-1');
  assert.strictEqual(sfu1.port, 3001, 'port must be the HTTP API port (3001), NOT the gossip port (4101)');
  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function testCustomHttpPortFromEnv() {
  process.env.PORT = '3010';
  process.env.POD_IP = '10.0.0.1';
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  mockMembership = new Map([
    ['sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101)],
  ]);

  const alive = adapter.getAliveNodes();
  assert.strictEqual(alive[0].port, 3010, 'PORT env must propagate to reported port');
  delete process.env.PORT;
  delete process.env.POD_IP;
}

async function testDeadNodesExcluded() {
  process.env.POD_IP = '10.0.0.1';
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  mockMembership = new Map([
    ['sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101, 'ALIVE')],
    ['sfu-2', membershipEntry('sfu-2', '10.0.0.3', 4101, 'DEAD')],
    ['sfu-3', membershipEntry('sfu-3', '10.0.0.4', 4101, 'SUSPECT')],
  ]);

  const alive = adapter.getAliveNodes();
  const ids = alive.map(n => n.id).sort();
  assert.deepStrictEqual(ids, ['sfu-1', 'sfu-3'], 'DEAD nodes must be excluded; SUSPECT included');
  const suspect = alive.find(n => n.id === 'sfu-3');
  assert.strictEqual(suspect.status, 'suspect');
  delete process.env.POD_IP;
}

async function testLocalNodeFallback() {
  // Local node's own metadata.address might not be stamped yet on early boot.
  // Falling back to POD_IP for the LOCAL node is OK — for peers it is NOT.
  process.env.POD_IP = '10.0.0.1';
  process.env.PORT = '3001';
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  // Local node has no metadata yet.
  mockMembership = new Map([
    ['sfu-0', { id: 'sfu-0', status: 'ALIVE', lastSeen: Date.now(), version: 0, lastUpdated: Date.now() }],
  ]);

  const alive = adapter.getAliveNodes();
  const self = alive.find(n => n.id === 'sfu-0');
  assert.ok(self, 'local node must still appear');
  assert.strictEqual(self.host, '10.0.0.1', 'local node falls back to POD_IP when metadata is missing');
  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function testPeerWithoutMetadataAddressExcluded() {
  // Peers without a metadata.address are unreachable — getAliveNodes must
  // exclude them, NOT silently return the local pod's IP.
  process.env.POD_IP = '10.0.0.1';
  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();
  mockMembership = new Map([
    ['sfu-1', { id: 'sfu-1', status: 'ALIVE', lastSeen: Date.now(), version: 0, lastUpdated: Date.now() }],
  ]);

  const alive = adapter.getAliveNodes();
  const sfu1 = alive.find(n => n.id === 'sfu-1');
  assert.strictEqual(sfu1, undefined, 'peer without metadata.address must be excluded (would otherwise leak POD_IP)');
  delete process.env.POD_IP;
}

async function main() {
  console.log('\n=== cluster-adapter.getAliveNodes() ===');
  const cases = [
    ['peer host comes from metadata.address (not POD_IP)', testPeerHostFromMetadataAddress],
    ['reported port is HTTP API port (not gossip TCP)', testPortIsHttpApiNotGossip],
    ['custom PORT env propagates', testCustomHttpPortFromEnv],
    ['DEAD nodes excluded; SUSPECT included', testDeadNodesExcluded],
    ['local node falls back to POD_IP when metadata missing', testLocalNodeFallback],
    ['peer without metadata.address is excluded (no IP leak)', testPeerWithoutMetadataAddressExcluded],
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
