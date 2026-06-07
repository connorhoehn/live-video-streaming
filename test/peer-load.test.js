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
const { defaultLoadSampler, KEY_PREFIX, BUCKET_KEY, TS_ZSET_KEY } = require('../src/cluster/peerLoad');

// ── In-memory mock-redis ───────────────────────────────────────────────────
//
// One instance backs a "shared store" — pass the same instance to the
// `redisMesh` of two gossipers and they see each other's writes, just like
// real Redis.
function makeMockRedis() {
  const store = new Map(); // key → object (HASH fields, all strings)
  const zset = new Map();  // key → Map<member, score> for sorted-set ops
  const client = {
    async hSet(key, fieldsOrField, maybeValue) {
      // Bulk form: hSet(key, {field: val, ...}) — legacy `peer-load:<nodeId>`
      // writes use this. Single-field form: hSet(key, field, val) — bucket
      // writes use this for `peer-loads-bucket → <nodeId> → JSON`.
      const existing = store.get(key) || {};
      if (typeof fieldsOrField === 'object' && fieldsOrField !== null) {
        for (const [k, v] of Object.entries(fieldsOrField)) existing[k] = String(v);
        store.set(key, existing);
        return Object.keys(fieldsOrField).length;
      }
      existing[fieldsOrField] = String(maybeValue);
      store.set(key, existing);
      return 1;
    },
    async hGetAll(key) {
      // Real client returns a fresh shallow copy (or {} for missing).
      const v = store.get(key);
      return v ? { ...v } : {};
    },
    async hDel(key, fieldOrFields) {
      const h = store.get(key);
      if (!h) return 0;
      const fields = Array.isArray(fieldOrFields) ? fieldOrFields : [fieldOrFields];
      let n = 0;
      for (const f of fields) {
        if (Object.prototype.hasOwnProperty.call(h, f)) { delete h[f]; n++; }
      }
      return n;
    },
    async zAdd(key, entry) {
      const entries = Array.isArray(entry) ? entry : [entry];
      if (!zset.has(key)) zset.set(key, new Map());
      const m = zset.get(key);
      for (const e of entries) m.set(e.value, e.score);
      return entries.length;
    },
    async zRem(key, memberOrMembers) {
      const m = zset.get(key);
      if (!m) return 0;
      const members = Array.isArray(memberOrMembers) ? memberOrMembers : [memberOrMembers];
      let n = 0;
      for (const member of members) if (m.delete(member)) n++;
      return n;
    },
    async zRangeByScore(key, min, max) {
      const m = zset.get(key);
      if (!m) return [];
      const parseBound = (b) => {
        if (b === '-inf') return { value: -Infinity, exclusive: false };
        if (b === '+inf' || b === 'inf') return { value: Infinity, exclusive: false };
        const s = String(b);
        if (s.startsWith('(')) return { value: Number(s.slice(1)), exclusive: true };
        return { value: Number(s), exclusive: false };
      };
      const lo = parseBound(min);
      const hi = parseBound(max);
      const out = [];
      for (const [member, score] of m.entries()) {
        if (lo.exclusive ? score <= lo.value : score < lo.value) continue;
        if (hi.exclusive ? score >= hi.value : score > hi.value) continue;
        out.push(member);
      }
      return out;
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
    _store: store,
    _zset: zset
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

// ── Bucket-schema tests (PEER_LOAD_USE_BUCKET=true read path) ─────────────

async function testDualWriteAlwaysOn() {
  // Writes must always populate BOTH the legacy per-pod HASH AND the new
  // bucket — independent of the read flag. That way the bucket is warm
  // the moment an operator flips PEER_LOAD_USE_BUCKET on.
  const prev = process.env.PEER_LOAD_USE_BUCKET;
  delete process.env.PEER_LOAD_USE_BUCKET;
  try {
    const mesh = makeMockRedis();
    const gossip = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-dual', intervalMs: 50 });
    gossip.start(() => ({ egressBps: 777, channelCount: 3, cpuPct: 8 }));
    await sleep(20);
    await gossip.stop();

    // Bucket entry should have existed at some point. After stop() it's
    // hDel'd, so verify via the ZSET — actually stop() also zRems. Use a
    // pre-stop assertion: re-run without stop().
    const mesh2 = makeMockRedis();
    const g2 = new PeerLoadGossip({ redisMesh: mesh2, nodeId: 'sfu-dual-2', intervalMs: 50 });
    g2.start(() => ({ egressBps: 333, channelCount: 1, cpuPct: 4 }));
    await sleep(20);
    // Legacy write must be present.
    assert.ok(mesh2.client._store.has(`${KEY_PREFIX}sfu-dual-2`), 'legacy HASH must be populated');
    // Bucket write must be present.
    const bucket = mesh2.client._store.get(BUCKET_KEY);
    assert.ok(bucket && bucket['sfu-dual-2'], 'bucket HASH must contain the pod field');
    const payload = JSON.parse(bucket['sfu-dual-2']);
    assert.strictEqual(payload.egressBps, '333');
    assert.strictEqual(payload.channelCount, '1');
    // ZSET freshness must record the pod.
    const zset = mesh2.client._zset.get(TS_ZSET_KEY);
    assert.ok(zset && zset.has('sfu-dual-2'), 'freshness ZSET must contain the pod');
    await g2.stop();
  } finally {
    if (prev === undefined) delete process.env.PEER_LOAD_USE_BUCKET;
    else process.env.PEER_LOAD_USE_BUCKET = prev;
  }
}

async function testBucketReadModeReturnsLiveMap() {
  // With the flag on, getPeerLoadMap reads from peer-loads-bucket. The
  // returned Map<nodeId, payload> must be byte-compatible with the legacy
  // shape — same field names, same value types — so ChannelRouter and
  // peerLoadProvider don't need branch-specific decoders.
  const prev = process.env.PEER_LOAD_USE_BUCKET;
  process.env.PEER_LOAD_USE_BUCKET = 'true';
  try {
    const mesh = makeMockRedis();
    const a = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-a', intervalMs: 50 });
    const b = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-b', intervalMs: 50 });
    a.start(() => ({ egressBps: 1000, channelCount: 1, cpuPct: 10, localConsumers: 5, activeChannels: 2 }));
    b.start(() => ({ egressBps: 2000, channelCount: 4, cpuPct: 20, pipeCount: 3 }));
    await sleep(20);

    const map = await a.getPeerLoadMap();
    await a.stop();
    await b.stop();

    assert.strictEqual(map.size, 2, 'bucket read should return both peers');
    const ea = map.get('sfu-a');
    assert.ok(ea, 'must contain sfu-a');
    assert.strictEqual(ea.egressBps, 1000);
    assert.strictEqual(ea.channelCount, 1);
    assert.strictEqual(ea.cpuPct, 10);
    assert.strictEqual(ea.localConsumers, 5);
    assert.strictEqual(ea.activeChannels, 2);
    // Topology fields that weren't populated decode as 0.
    assert.strictEqual(ea.pipeCount, 0);
    assert.strictEqual(ea.pipedProducers, 0);
    assert.ok(typeof ea.ts === 'number' && ea.ts > 0);

    const eb = map.get('sfu-b');
    assert.strictEqual(eb.egressBps, 2000);
    assert.strictEqual(eb.pipeCount, 3);
  } finally {
    if (prev === undefined) delete process.env.PEER_LOAD_USE_BUCKET;
    else process.env.PEER_LOAD_USE_BUCKET = prev;
  }
}

async function testBucketReadModeFiltersStaleViaZset() {
  // The freshness ZSET filter must drop entries whose score is older than
  // (now - staleAfterMs) WITHOUT reading their JSON payload. Verify by
  // hand-poisoning the ZSET score for one peer.
  const prev = process.env.PEER_LOAD_USE_BUCKET;
  process.env.PEER_LOAD_USE_BUCKET = 'true';
  try {
    const mesh = makeMockRedis();
    const gossip = new PeerLoadGossip({
      redisMesh: mesh,
      nodeId: 'sfu-fresh',
      intervalMs: 1000,
      staleAfterMs: 1000
    });
    gossip.start(() => ({ egressBps: 50, channelCount: 1, cpuPct: 5 }));
    await sleep(20);

    // Inject a stale peer directly into both bucket and ZSET.
    const staleTs = Date.now() - 60_000;
    const staleHash = mesh.client._store.get(BUCKET_KEY) || {};
    staleHash['sfu-stale'] = JSON.stringify({
      egressBps: '999', channelCount: '99', cpuPct: '99', ts: String(staleTs)
    });
    mesh.client._store.set(BUCKET_KEY, staleHash);
    if (!mesh.client._zset.has(TS_ZSET_KEY)) mesh.client._zset.set(TS_ZSET_KEY, new Map());
    mesh.client._zset.get(TS_ZSET_KEY).set('sfu-stale', staleTs);

    const map = await gossip.getPeerLoadMap();
    await gossip.stop();

    assert.ok(map.has('sfu-fresh'), 'fresh entry must be present');
    assert.strictEqual(map.has('sfu-stale'), false, 'stale entry must be filtered out via ZSET');
  } finally {
    if (prev === undefined) delete process.env.PEER_LOAD_USE_BUCKET;
    else process.env.PEER_LOAD_USE_BUCKET = prev;
  }
}

async function testStopRemovesFromBucket() {
  // Graceful shutdown should yank the pod out of both legacy key and
  // bucket schema immediately, so cluster snapshots don't briefly
  // include a dead pod between stop() and the next prune.
  const mesh = makeMockRedis();
  const gossip = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'sfu-leaving', intervalMs: 50 });
  gossip.start(() => ({ egressBps: 10, channelCount: 1, cpuPct: 1 }));
  await sleep(20);
  // Pre-stop: in bucket + zset.
  const bucketBefore = mesh.client._store.get(BUCKET_KEY) || {};
  assert.ok(bucketBefore['sfu-leaving'], 'pre-stop bucket should contain entry');
  await gossip.stop();
  // Post-stop: removed from both.
  const bucketAfter = mesh.client._store.get(BUCKET_KEY) || {};
  assert.strictEqual(bucketAfter['sfu-leaving'], undefined, 'stop() should hDel from bucket');
  const zset = mesh.client._zset.get(TS_ZSET_KEY);
  if (zset) {
    assert.strictEqual(zset.has('sfu-leaving'), false, 'stop() should zRem from freshness set');
  }
  // Legacy key also gone.
  assert.strictEqual(mesh.client._store.has(`${KEY_PREFIX}sfu-leaving`), false);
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
  results.push(await runTest('dual-write populates legacy + bucket regardless of flag', testDualWriteAlwaysOn));
  results.push(await runTest('bucket-read mode returns live Map<nodeId, payload>', testBucketReadModeReturnsLiveMap));
  results.push(await runTest('bucket-read mode filters stale entries via ZSET', testBucketReadModeFiltersStaleViaZset));
  results.push(await runTest('stop() removes own pod from bucket + ZSET', testStopRemovesFromBucket));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
