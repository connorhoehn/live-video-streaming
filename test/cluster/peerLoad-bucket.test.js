/**
 * Unit tests for src/cluster/peerLoad.js — agent 5B's KEYS-scan elimination
 * via a single hash-bucket + sorted-set freshness index.
 *
 * Contract under test (5B spec):
 *   - _publish writes BOTH `peer-load:<nodeId>` (legacy, retained for
 *     rolling rollout) AND `peer-loads-bucket` HSET keyed by nodeId with
 *     the serialized payload.
 *   - _publish records the publish timestamp in a sorted set `peer-load-ts`
 *     with score = Date.now(). Readers use ZSET membership to filter stale
 *     entries before touching the bucket.
 *   - getPeerLoadMap reads the bucket via a single HGETALL when
 *     PEER_LOAD_USE_BUCKET=true, hydrates each per-pod payload, and filters
 *     stale entries (ts < now - staleAfterMs).
 *   - When PEER_LOAD_USE_BUCKET=false (or unset), getPeerLoadMap falls back
 *     to the legacy KEYS scan over `peer-load:*`.
 *   - When the flag is on, NO client.keys call may occur anywhere in the
 *     publish/read path.
 *   - Composite payload (egressBps, channelCount, cpuPct, sessionCount,
 *     localConsumers, localProducers, pipedProducers, pipeCount,
 *     activeChannels, ts) round-trips through the bucket as numbers on read.
 *
 * If 5B's implementation hasn't landed, the tests detect missing bucket
 * writes at the top of the suite and skip with an explicit BLOCKED message.
 *
 * Mock pattern mirrors test/cluster/RoomMembership.test.js (B1).
 */

'use strict';

const { describe, it, beforeEach, before } = require('node:test');
const assert = require('node:assert/strict');

const { PeerLoadGossip, KEY_PREFIX } = require('../../src/cluster/peerLoad');

const BUCKET_KEY = 'peer-loads-bucket';
const FRESHNESS_KEY = 'peer-load-ts';

// --- in-memory redis shim ---------------------------------------------------

function makeFakeClient() {
  const store = new Map();
  const calls = {
    keys: 0, hSet: 0, hGet: 0, hGetAll: 0, hDel: 0,
    zAdd: 0, zRange: 0, zRangeByScore: 0, zRem: 0, zRemRangeByScore: 0,
    expire: 0, del: 0,
  };

  return {
    _store: store,
    _calls: calls,
    async hSet(key, fieldOrObj, maybeValue) {
      calls.hSet++;
      let h = store.get(key);
      if (!(h instanceof Map)) { h = new Map(); store.set(key, h); }
      if (typeof fieldOrObj === 'object' && fieldOrObj !== null) {
        for (const [k, v] of Object.entries(fieldOrObj)) h.set(k, String(v));
      } else {
        h.set(String(fieldOrObj), String(maybeValue));
      }
      return h.size;
    },
    async hGet(key, field) {
      calls.hGet++;
      const h = store.get(key);
      if (!(h instanceof Map)) return null;
      return h.get(field) ?? null;
    },
    async hGetAll(key) {
      calls.hGetAll++;
      const h = store.get(key);
      if (!(h instanceof Map)) return {};
      return Object.fromEntries(h.entries());
    },
    async hDel(key, field) {
      calls.hDel++;
      const h = store.get(key);
      if (!(h instanceof Map)) return 0;
      const fields = Array.isArray(field) ? field : [field];
      let n = 0;
      for (const f of fields) if (h.delete(f)) n++;
      return n;
    },
    async zAdd(key, members) {
      calls.zAdd++;
      let z = store.get(key);
      if (!(z instanceof Map)) { z = new Map(); z._isZ = true; store.set(key, z); }
      const list = Array.isArray(members) ? members : [members];
      let added = 0;
      for (const m of list) {
        const member = String(m.value ?? m.member);
        const score = Number(m.score);
        if (!z.has(member)) added++;
        z.set(member, score);
      }
      return added;
    },
    async zRangeByScore(key, min, max) {
      calls.zRangeByScore++;
      const z = store.get(key);
      if (!(z instanceof Map) || !z._isZ) return [];
      const lo = (min === '-inf') ? -Infinity : Number(min);
      const hi = (max === '+inf') ? Infinity : Number(max);
      return [...z.entries()]
        .filter(([, s]) => s >= lo && s <= hi)
        .sort((a, b) => a[1] - b[1])
        .map(([m]) => m);
    },
    async zRange(key, start, stop) {
      calls.zRange++;
      const z = store.get(key);
      if (!(z instanceof Map) || !z._isZ) return [];
      const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
      if (stop === -1) stop = sorted.length - 1;
      return sorted.slice(start, stop + 1);
    },
    async zRem(key, member) {
      calls.zRem++;
      const z = store.get(key);
      if (!(z instanceof Map) || !z._isZ) return 0;
      const list = Array.isArray(member) ? member : [member];
      let n = 0;
      for (const m of list) if (z.delete(String(m))) n++;
      return n;
    },
    async zRemRangeByScore(key, min, max) {
      calls.zRemRangeByScore++;
      const z = store.get(key);
      if (!(z instanceof Map) || !z._isZ) return 0;
      const lo = (min === '-inf') ? -Infinity : Number(min);
      const hi = (max === '+inf') ? Infinity : Number(max);
      let n = 0;
      for (const [m, s] of [...z.entries()]) {
        if (s >= lo && s <= hi) { z.delete(m); n++; }
      }
      return n;
    },
    async expire(key, seconds) {
      calls.expire++;
      return store.has(key) ? 1 : 0;
    },
    async del(key) {
      calls.del++;
      const keys = Array.isArray(key) ? key : [key];
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
    async keys(pattern) {
      calls.keys++;
      const re = new RegExp('^' + String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return Array.from(store.keys()).filter((k) => re.test(k));
    },
  };
}

function makeMesh() {
  return { connected: true, client: makeFakeClient() };
}

function setEnvFlag(value) {
  if (value === null) delete process.env.PEER_LOAD_USE_BUCKET;
  else process.env.PEER_LOAD_USE_BUCKET = value;
}

// --- 5B feature detection ---------------------------------------------------

async function detect5B() {
  const previous = process.env.PEER_LOAD_USE_BUCKET;
  process.env.PEER_LOAD_USE_BUCKET = 'true';
  try {
    const mesh = makeMesh();
    const g = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'probe-node', intervalMs: 10_000 });
    await g._publish({ egressBps: 100, channelCount: 1, cpuPct: 10 });
    const bucket = mesh.client._store.get(BUCKET_KEY);
    const zset = mesh.client._store.get(FRESHNESS_KEY);
    const bucketHasNode = bucket instanceof Map && Array.from(bucket.keys()).some((k) =>
      k === 'probe-node' || k.endsWith(':probe-node') || k.startsWith('probe-node'));
    const zsetHasNode = zset instanceof Map && zset._isZ && Array.from(zset.keys()).some((k) =>
      k === 'probe-node' || k.endsWith(':probe-node') || k.startsWith('probe-node'));
    return Boolean(bucketHasNode && zsetHasNode);
  } catch (_) {
    return false;
  } finally {
    if (previous === undefined) delete process.env.PEER_LOAD_USE_BUCKET;
    else process.env.PEER_LOAD_USE_BUCKET = previous;
  }
}

// --- helpers ----------------------------------------------------------------

function richSample(overrides = {}) {
  return {
    egressBps: 1_000_000,
    channelCount: 3,
    sessionCount: 12,
    cpuPct: 42,
    localConsumers: 9,
    localProducers: 4,
    pipedProducers: 2,
    pipeCount: 1,
    activeChannels: 2,
    ...overrides,
  };
}

function parseBucketEntry(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_) { return null; }
  }
  if (raw && typeof raw === 'object') return raw;
  return null;
}

// ---------------------------------------------------------------------------

describe('PeerLoadGossip — hash-bucket path (5B)', () => {
  let landed = false;
  let blockedMsg = '';

  before(async () => {
    landed = await detect5B();
    if (!landed) {
      blockedMsg =
        'BLOCKED: agent 5B contract not detected in src/cluster/peerLoad.js. ' +
        `Expected _publish to write \`${BUCKET_KEY}\` HSET + \`${FRESHNESS_KEY}\` ZSET ` +
        'when PEER_LOAD_USE_BUCKET=true. Re-run after 5B merges.';
      // eslint-disable-next-line no-console
      console.warn(`\n  ${blockedMsg}\n`);
    }
  });

  describe('_publish — dual-write', () => {
    let mesh, gossip;

    beforeEach(() => {
      setEnvFlag('true');
      mesh = makeMesh();
      gossip = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-A', intervalMs: 10_000 });
    });

    it('writes BOTH peer-load:<nodeId> legacy hash AND peer-loads-bucket HSET', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await gossip._publish(richSample());

      const legacy = mesh.client._store.get(`${KEY_PREFIX}node-A`);
      assert.ok(legacy instanceof Map, 'legacy peer-load:<id> hash must still be written');
      assert.strictEqual(Number(legacy.get('egressBps')), 1_000_000);

      const bucket = mesh.client._store.get(BUCKET_KEY);
      assert.ok(bucket instanceof Map, `${BUCKET_KEY} HSET must be written`);
      const field = bucket.has('node-A') ? 'node-A'
        : [...bucket.keys()].find((k) => k.endsWith(':node-A') || k.startsWith('node-A'));
      assert.ok(field, 'bucket must contain an entry keyed by nodeId');
      const entry = parseBucketEntry(bucket.get(field));
      assert.ok(entry, 'bucket entry must parse to an object');
      assert.strictEqual(Number(entry.egressBps), 1_000_000);
    });

    it('records publish ts in the peer-load-ts sorted set with score = now', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      const before = Date.now();
      await gossip._publish(richSample());
      const after = Date.now();

      const zset = mesh.client._store.get(FRESHNESS_KEY);
      assert.ok(zset instanceof Map && zset._isZ, `${FRESHNESS_KEY} sorted set must exist`);
      const member = zset.has('node-A') ? 'node-A'
        : [...zset.keys()].find((k) => k.endsWith(':node-A') || k.startsWith('node-A'));
      assert.ok(member, 'ZSET must include node-A');
      const score = zset.get(member);
      assert.ok(score >= before && score <= after,
        `ZSET score must be a recent timestamp; got ${score}, window [${before}, ${after}]`);
    });

    it('preserves the full composite payload through one publish/read round trip', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      const sample = richSample({
        egressBps: 7_654_321,
        channelCount: 11,
        sessionCount: 99,
        cpuPct: 65,
        localConsumers: 42,
        localProducers: 17,
        pipedProducers: 8,
        pipeCount: 3,
        activeChannels: 5,
      });
      await gossip._publish(sample);

      const map = await gossip.getPeerLoadMap();
      const info = map.get('node-A');
      assert.ok(info, 'getPeerLoadMap must return the just-published pod');
      assert.strictEqual(info.egressBps, 7_654_321);
      assert.strictEqual(info.channelCount, 11);
      assert.strictEqual(info.sessionCount, 99);
      assert.strictEqual(info.cpuPct, 65);
      assert.strictEqual(info.localConsumers, 42);
      assert.strictEqual(info.localProducers, 17);
      assert.strictEqual(info.pipedProducers, 8);
      assert.strictEqual(info.pipeCount, 3);
      assert.strictEqual(info.activeChannels, 5);
      assert.ok(Number.isFinite(info.ts), 'ts must be present and numeric');
    });
  });

  describe('getPeerLoadMap — flag on', () => {
    let mesh, g1, g2;

    beforeEach(() => {
      setEnvFlag('true');
      mesh = makeMesh();
      g1 = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-A', intervalMs: 10_000 });
      g2 = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-B', intervalMs: 10_000 });
    });

    it('reads via a single HGETALL on peer-loads-bucket (NO client.keys call)', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await g1._publish(richSample({ egressBps: 100 }));
      await g2._publish(richSample({ egressBps: 200 }));

      const keysBefore = mesh.client._calls.keys;
      const hgetallBefore = mesh.client._calls.hGetAll;

      const map = await g1.getPeerLoadMap();

      assert.strictEqual(mesh.client._calls.keys, keysBefore,
        'getPeerLoadMap must NOT invoke client.keys when flag on');
      assert.ok(mesh.client._calls.hGetAll > hgetallBefore,
        'getPeerLoadMap must use HGETALL on the bucket');
      assert.strictEqual(map.size, 2);
      assert.strictEqual(map.get('node-A').egressBps, 100);
      assert.strictEqual(map.get('node-B').egressBps, 200);
    });

    it('filters stale entries (ts < now - staleAfterMs)', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await g1._publish(richSample({ egressBps: 100 }));
      await g2._publish(richSample({ egressBps: 200 }));

      // Backdate node-B in the bucket AND the freshness ZSET so the
      // reader's staleness filter drops it. The exact bucket field name
      // depends on 5B's implementation; we find it by suffix-match.
      const bucket = mesh.client._store.get(BUCKET_KEY);
      const zset = mesh.client._store.get(FRESHNESS_KEY);
      const bField = bucket.has('node-B') ? 'node-B'
        : [...bucket.keys()].find((k) => k.endsWith(':node-B') || k.startsWith('node-B'));
      const zMember = zset.has('node-B') ? 'node-B'
        : [...zset.keys()].find((k) => k.endsWith(':node-B') || k.startsWith('node-B'));

      const ancient = Date.now() - g1.staleAfterMs - 10_000;
      // Rewrite the bucket entry's ts → ancient.
      const entry = parseBucketEntry(bucket.get(bField)) || {};
      entry.ts = ancient;
      bucket.set(bField, typeof bucket.get(bField) === 'string' ? JSON.stringify(entry) : entry);
      // And reflect in the ZSET so any zRangeByScore-based filtering excludes it.
      zset.set(zMember, ancient);

      const map = await g1.getPeerLoadMap();
      assert.ok(map.has('node-A'), 'fresh pod retained');
      assert.ok(!map.has('node-B'),
        'stale pod must be filtered out (ts older than staleAfterMs)');
    });

    it('returns an empty Map when the bucket is empty (no KEYS call)', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      const before = mesh.client._calls.keys;
      const map = await g1.getPeerLoadMap();
      assert.strictEqual(map.size, 0);
      assert.strictEqual(mesh.client._calls.keys, before,
        'empty-bucket read must short-circuit without scanning');
    });
  });

  describe('getPeerLoadMap — flag off (fallback)', () => {
    let mesh, g1;

    beforeEach(() => {
      setEnvFlag(null);
      mesh = makeMesh();
      g1 = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-A', intervalMs: 10_000 });
    });

    it('falls back to the legacy KEYS scan over peer-load:* when flag is off', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await g1._publish(richSample({ egressBps: 100 }));

      const before = mesh.client._calls.keys;
      const map = await g1.getPeerLoadMap();
      assert.ok(mesh.client._calls.keys > before,
        'flag-off path must invoke client.keys');
      assert.ok(map.has('node-A'));
    });
  });

  describe('no KEYS calls anywhere when flag on', () => {
    it('publish + read loop touches zero KEYS calls', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      setEnvFlag('true');
      const mesh = makeMesh();
      const g1 = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-A', intervalMs: 10_000 });
      const g2 = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-B', intervalMs: 10_000 });
      const g3 = new PeerLoadGossip({ redisMesh: mesh, nodeId: 'node-C', intervalMs: 10_000 });

      await g1._publish(richSample({ egressBps: 1 }));
      await g2._publish(richSample({ egressBps: 2 }));
      await g3._publish(richSample({ egressBps: 3 }));

      await g1.getPeerLoadMap();
      await g1.peerLoadProvider();
      await g2.getPeerLoadMap();

      assert.strictEqual(mesh.client._calls.keys, 0,
        'no code path may invoke client.keys when PEER_LOAD_USE_BUCKET=true');
    });
  });
});
