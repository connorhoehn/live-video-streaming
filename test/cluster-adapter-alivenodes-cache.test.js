/**
 * Verifies ClusterAdapter.getAliveNodes() memoization:
 *
 *  1. Repeated calls inside the TTL window reuse the cached array.
 *  2. A membership-change event from the cluster manager invalidates the
 *     cache so the next call returns the new view.
 *  3. When the cluster facade doesn't expose `on()` (test harnesses,
 *     interface drift), the cache falls back to a tightened TTL and still
 *     observes new membership after the TTL expires.
 *
 * Backs E1 audit finding #10. Hot callers (5s metrics loop, /api/nodes,
 * 307-redirect alive-set check, RouterManager.fetchRemoteRouters) all
 * tolerate sub-poll-cadence staleness.
 *
 * Run with: node test/cluster-adapter-alivenodes-cache.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');

let mockMembership = new Map();
let mockClusterManager = null;

function makeClusterManager({ withEvents = true } = {}) {
  if (withEvents) {
    const em = new EventEmitter();
    em.getMembership = () => mockMembership;
    return em;
  }
  return { getMembership: () => mockMembership };
}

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
      clusterManager: mockClusterManager,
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

// distributed-core/messaging/peer is referenced at module-load by cluster-adapter
// — stub it so we don't drag in the real PeerMessageDispatcher.
const peerStub = {
  PeerMessageDispatcher: class {
    constructor() {}
    start() {}
    stop() {}
    handle() {}
    handleRequest() {}
  },
};

const Module = require('module');
const origLoad = Module._load;
Module._load = function patched(request, parent, ...rest) {
  if (request === 'distributed-core') return dcoreStub;
  if (request === 'distributed-core/messaging/peer') return peerStub;
  return origLoad.call(this, request, parent, ...rest);
};

const adapterPath = path.resolve(__dirname, '../src/services/cluster-adapter.js');
delete require.cache[adapterPath];
const ClusterAdapter = require(adapterPath);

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function testRepeatedCallsReturnSameArray() {
  process.env.POD_IP = '10.0.0.1';
  process.env.PORT = '3001';
  mockClusterManager = makeClusterManager({ withEvents: true });

  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  mockMembership = new Map([
    ['sfu-0', membershipEntry('sfu-0', '10.0.0.1', 4101)],
    ['sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101)],
  ]);

  const a = adapter.getAliveNodes();
  const b = adapter.getAliveNodes();
  const c = adapter.getAliveNodes();
  assert.strictEqual(a, b, 'second call must reuse cached array reference');
  assert.strictEqual(b, c, 'third call must reuse cached array reference');
  assert.strictEqual(a.length, 2, 'cached array must contain both members');

  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function testMembershipEventInvalidates() {
  process.env.POD_IP = '10.0.0.1';
  process.env.PORT = '3001';
  mockClusterManager = makeClusterManager({ withEvents: true });

  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  mockMembership = new Map([
    ['sfu-0', membershipEntry('sfu-0', '10.0.0.1', 4101)],
    ['sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101)],
  ]);
  const before = adapter.getAliveNodes();
  assert.strictEqual(before.length, 2);

  // Mutate membership and emit member:joined — cache must invalidate.
  mockMembership.set('sfu-2', membershipEntry('sfu-2', '10.0.0.3', 4101));
  mockClusterManager.emit('member:joined', { nodeId: 'sfu-2' });

  const after = adapter.getAliveNodes();
  assert.notStrictEqual(after, before, 'cache must rebuild after member:joined');
  assert.strictEqual(after.length, 3, 'new member must be visible');
  assert.ok(after.find((n) => n.id === 'sfu-2'), 'sfu-2 must be present after invalidation');

  // Likewise for member:left.
  mockMembership.delete('sfu-1');
  mockClusterManager.emit('member:left', 'sfu-1');
  const afterLeft = adapter.getAliveNodes();
  assert.strictEqual(afterLeft.length, 2, 'departed member must drop out after member:left');
  assert.ok(!afterLeft.find((n) => n.id === 'sfu-1'), 'sfu-1 must be gone');

  // And member:updated — covers SUSPECT / DEAD transitions.
  mockMembership.set('sfu-2', membershipEntry('sfu-2', '10.0.0.3', 4101, 'DEAD'));
  mockClusterManager.emit('member:updated', { nodeId: 'sfu-2' });
  const afterDeath = adapter.getAliveNodes();
  assert.ok(!afterDeath.find((n) => n.id === 'sfu-2'), 'DEAD node must drop after member:updated');

  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function testMembershipUpdatedEventInvalidates() {
  process.env.POD_IP = '10.0.0.1';
  process.env.PORT = '3001';
  mockClusterManager = makeClusterManager({ withEvents: true });

  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  mockMembership = new Map([
    ['sfu-0', membershipEntry('sfu-0', '10.0.0.1', 4101)],
  ]);
  const before = adapter.getAliveNodes();

  mockMembership.set('sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101));
  mockClusterManager.emit('membership:updated', mockMembership);

  const after = adapter.getAliveNodes();
  assert.notStrictEqual(after, before, 'cache must rebuild after membership:updated');
  assert.strictEqual(after.length, 2);

  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function testFallbackTtlWhenNoEvents() {
  // Cluster manager without `on` — verifies the defensive TTL-only path.
  process.env.POD_IP = '10.0.0.1';
  process.env.PORT = '3001';
  mockClusterManager = makeClusterManager({ withEvents: false });

  const adapter = new ClusterAdapter('sfu-0', { clusterPort: 4101 });
  await adapter.initialize();

  // Confirm the adapter shortened the TTL to the fallback bound.
  assert.strictEqual(
    adapter._aliveNodesCacheTtlMs,
    100,
    'TTL must be tightened to 100ms when membership events are unavailable'
  );
  assert.strictEqual(
    adapter._aliveNodesEventsWired,
    false,
    'events-wired flag must remain false in fallback mode'
  );

  mockMembership = new Map([
    ['sfu-0', membershipEntry('sfu-0', '10.0.0.1', 4101)],
  ]);
  const first = adapter.getAliveNodes();
  // Inside TTL — cached.
  const second = adapter.getAliveNodes();
  assert.strictEqual(first, second, 'inside TTL the cache must hold');

  // Add a member and wait for TTL to expire.
  mockMembership.set('sfu-1', membershipEntry('sfu-1', '10.0.0.2', 4101));
  await sleep(150);
  const third = adapter.getAliveNodes();
  assert.notStrictEqual(third, first, 'after TTL the cache must rebuild');
  assert.strictEqual(third.length, 2, 'new member must surface after TTL expiry');

  delete process.env.POD_IP;
  delete process.env.PORT;
}

async function main() {
  console.log('\n=== cluster-adapter.getAliveNodes() memoization ===');
  const cases = [
    ['repeated calls inside TTL reuse the cached array', testRepeatedCallsReturnSameArray],
    ['member:joined / member:left / member:updated invalidate the cache', testMembershipEventInvalidates],
    ['membership:updated invalidates the cache', testMembershipUpdatedEventInvalidates],
    ['fallback TTL applies when cluster manager has no event surface', testFallbackTtlWhenNoEvents],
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
