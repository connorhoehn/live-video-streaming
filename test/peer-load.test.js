/**
 * Unit tests for src/cluster/peerLoad.js (TD-20).
 *
 * Vanilla node — no test runner. Exercises the gossip layer against an
 * in-memory mock-redis client that implements just enough of the v5 redis
 * client surface (`hSet`, `hGetAll`, `keys`, `expire`, `del`) to drive the
 * code paths PeerLoadGossip uses.
 */

'use strict';

const assert = require('assert');
const PeerLoadGossip = require('../src/cluster/peerLoad');
const { defaultLoadSampler, KEY_PREFIX } = require('../src/cluster/peerLoad');

// ── In-memory mock-redis ───────────────────────────────────────────────────
//
// One instance backs a "shared store" — pass the same instance to the
// `redisMesh` of two gossipers and they see each other's writes, just like
// real Redis.
function makeMockRedis() {
  const store = new Map(); // key → object (HASH fields, all strings)
  const client = {
    async hSet(key, fields) {
      const existing = store.get(key) || {};
      for (const [k, v] of Object.entries(fields)) existing[k] = String(v);
      store.set(key, existing);
      return Object.keys(fields).length;
    },
    async hGetAll(key) {
      // Real client returns a fresh shallow copy (or {} for missing).
      const v = store.get(key);
      return v ? { ...v } : {};
    },
    async keys(pattern) {
      // Only the trailing-`*` glob is used by peerLoad.js.
      if (pattern.endsWith('*')) {
        const prefix = pattern.slice(0, -1);
        return [...store.keys()].filter((k) => k.startsWith(prefix));
      }
      return store.has(pattern) ? [pattern] : [];
    },
    async expire(_key, _seconds) { return 1; },
    async del(key) {
      if (Array.isArray(key)) {
        let n = 0;
        for (const k of key) if (store.delete(k)) n++;
        return n;
      }
      return store.delete(key) ? 1 : 0;
    },
    // test-only: rewrite a field directly (used to age an entry)
    _setField(key, field, value) {
      const h = store.get(key) || {};
      h[field] = String(value);
      store.set(key, h);
    },
    _store: store
  };
  return { connected: true, client };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTest(name, fn) {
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

// ── Tests ──────────────────────────────────────────────────────────────────

async function testSamplerShape() {
  const fakeProducerStats = [
    { egressBps: 100 },
    { bitrate: 250 },
    { bytesPerSec: 50 }
  ];
  const deps = {
    transportManager: { getProducerStats: () => fakeProducerStats },
    channelOwnership: { list: () => ['arn:a', 'arn:b', 'arn:c'] }
  };
  const sample = defaultLoadSampler(deps);
  assert.ok(sample && typeof sample === 'object', 'sample should be an object');
  assert.strictEqual(typeof sample.egressBps, 'number', 'egressBps must be a number');
  assert.strictEqual(typeof sample.channelCount, 'number', 'channelCount must be a number');
  assert.strictEqual(typeof sample.cpuPct, 'number', 'cpuPct must be a number');
  assert.strictEqual(sample.egressBps, 400, 'egressBps should sum across the producer stat shapes');
  assert.strictEqual(sample.channelCount, 3, 'channelCount should match channelOwnership.list().length');
  assert.ok(sample.cpuPct >= 0 && sample.cpuPct <= 100, 'cpuPct should be in [0, 100]');

  // Missing-source fallbacks: every field zero, no throw.
  const empty = defaultLoadSampler({});
  assert.strictEqual(empty.egressBps, 0);
  assert.strictEqual(empty.channelCount, 0);
  assert.ok(empty.cpuPct >= 0 && empty.cpuPct <= 100);
}

async function testSelfRoundTrip() {
  const mesh = makeMockRedis();
  const gossip = new PeerLoadGossip({
    redisMesh: mesh,
    nodeId: 'sfu-self',
    intervalMs: 50,
    staleAfterMs: 30000
  });

  let calls = 0;
  gossip.start(() => {
    calls++;
    return { egressBps: 1234, channelCount: 2, cpuPct: 17.5 };
  });

  // start() fires once immediately — give the microtask queue a turn to
  // resolve the publish.
  await sleep(20);
  assert.ok(calls >= 1, 'sampler should have fired at least once');

  const map = await gossip.getPeerLoadMap();
  await gossip.stop();

  assert.ok(map.has('sfu-self'), 'getPeerLoadMap should include our own entry');
  const entry = map.get('sfu-self');
  assert.strictEqual(entry.egressBps, 1234);
  assert.strictEqual(entry.channelCount, 2);
  assert.strictEqual(entry.cpuPct, 17.5);
  assert.ok(typeof entry.ts === 'number' && entry.ts > 0, 'entry.ts should be a numeric timestamp');

  // Post-stop: own key was deleted.
  assert.strictEqual(mesh.client._store.has(`${KEY_PREFIX}sfu-self`), false, 'stop() should delete own key');
}

async function testTwoPeersSeeEachOther() {
  const mesh = makeMockRedis(); // one shared store

  const a = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-a', intervalMs: 50 });
  const b = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-b', intervalMs: 50 });

  a.start(() => ({ egressBps: 1000, channelCount: 1, cpuPct: 10 }));
  b.start(() => ({ egressBps: 2000, channelCount: 4, cpuPct: 20 }));

  await sleep(20);

  const fromA = await a.getPeerLoadMap();
  const fromB = await b.getPeerLoadMap();

  await a.stop();
  await b.stop();

  assert.strictEqual(fromA.size, 2, 'A should see both peers');
  assert.strictEqual(fromB.size, 2, 'B should see both peers');
  assert.ok(fromA.has('sfu-a') && fromA.has('sfu-b'), 'A map must contain a + b');
  assert.ok(fromB.has('sfu-a') && fromB.has('sfu-b'), 'B map must contain a + b');
  assert.strictEqual(fromA.get('sfu-b').egressBps, 2000);
  assert.strictEqual(fromB.get('sfu-a').egressBps, 1000);
}

async function testStaleEntriesFiltered() {
  const mesh = makeMockRedis();
  const gossip = new PeerLoadGossip({
    redisMesh: mesh,
    nodeId: 'sfu-fresh',
    intervalMs: 1000,
    staleAfterMs: 1000
  });

  gossip.start(() => ({ egressBps: 50, channelCount: 1, cpuPct: 5 }));
  await sleep(20);

  // Inject a peer whose `ts` is well past the stale window.
  const staleKey = `${KEY_PREFIX}sfu-stale`;
  await mesh.client.hSet(staleKey, {
    egressBps: '999',
    channelCount: '99',
    cpuPct: '99',
    ts: String(Date.now() - 60_000) // 60s old, staleAfterMs = 1s
  });

  const map = await gossip.getPeerLoadMap();
  await gossip.stop();

  assert.ok(map.has('sfu-fresh'), 'fresh entry should be present');
  assert.strictEqual(map.has('sfu-stale'), false, 'stale entry must be filtered out by getPeerLoadMap');
}

async function testPeerLoadProviderShape() {
  const mesh = makeMockRedis();
  const a = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-a', intervalMs: 50 });
  const b = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-b', intervalMs: 50 });

  a.start(() => ({ egressBps: 1500, channelCount: 1, sessionCount: 0, cpuPct: 10 }));
  b.start(() => ({ egressBps: 3000, channelCount: 4, sessionCount: 0, cpuPct: 20 }));

  await sleep(20);
  const provider = await a.peerLoadProvider();
  await a.stop();
  await b.stop();

  // RebalancePolicy expects exactly Map<nodeId, number> — every value must
  // be a primitive number, not the rich {egressBps, ...} shape. The value
  // is now a composite weighted-cost score: bandwidth + sessions*1000 +
  // channels*5000, multiplied by a (1 + cpuPct/100 * 5) CPU dampener.
  // Formula lives in src/cluster/peerLoad.js peerLoadProvider().
  //
  // sfu-a: (1500 + 0*1000 + 1*5000) * (1 + 10/100*5) = 6500 * 1.5 = 9750
  // sfu-b: (3000 + 0*1000 + 4*5000) * (1 + 20/100*5) = 23000 * 2.0 = 46000
  assert.strictEqual(provider.size, 2, 'provider should report both peers');
  assert.strictEqual(provider.get('sfu-a'), 9750, 'sfu-a composite cost score');
  assert.strictEqual(provider.get('sfu-b'), 46000, 'sfu-b composite cost score');
  assert.ok(provider.get('sfu-b') > provider.get('sfu-a'), 'higher-load pod should rank higher');
  for (const v of provider.values()) {
    assert.strictEqual(typeof v, 'number', `provider value must be a number, got ${typeof v}`);
  }
}

async function testPeerLoadProviderEmptyWithoutRedis() {
  const gossip = new PeerLoadGossip({ nodeId: 'sfu-orphan', intervalMs: 50 });
  const provider = await gossip.peerLoadProvider();
  // An empty Map signals "abstain" to RebalancePolicy — better than emitting
  // a zero-loaded view when the data source is genuinely unavailable.
  assert.ok(provider instanceof Map, 'must return a Map even without redis');
  assert.strictEqual(provider.size, 0, 'must be empty without redis');
}

async function testGracefulWithoutRedis() {
  // No redisMesh wired — start/stop must be no-ops, getPeerLoadMap empty.
  const gossip = new PeerLoadGossip({ nodeId: 'sfu-no-redis', intervalMs: 50 });
  let called = 0;
  gossip.start(() => { called++; return { egressBps: 1, channelCount: 1, cpuPct: 1 }; });
  await sleep(20);
  const map = await gossip.getPeerLoadMap();
  await gossip.stop();
  assert.strictEqual(called, 0, 'sampler must not fire when redisMesh is missing');
  assert.strictEqual(map.size, 0, 'map should be empty without redis');
}

async function main() {
  console.log('\n=== peer-load gossip (TD-20) ===');
  const results = [];
  results.push(await runTest('defaultLoadSampler returns expected shape', testSamplerShape));
  results.push(await runTest('start + getPeerLoadMap returns own entry', testSelfRoundTrip));
  results.push(await runTest('two gossipers on a shared mock-redis see each other', testTwoPeersSeeEachOther));
  results.push(await runTest('stale entries filtered by getPeerLoadMap', testStaleEntriesFiltered));
  results.push(await runTest('peerLoadProvider returns Map<nodeId, number>', testPeerLoadProviderShape));
  results.push(await runTest('peerLoadProvider returns empty Map without redis', testPeerLoadProviderEmptyWithoutRedis));
  results.push(await runTest('graceful when redisMesh is absent', testGracefulWithoutRedis));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
