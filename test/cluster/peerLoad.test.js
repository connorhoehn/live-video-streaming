/**
 * Unit tests for src/cluster/peerLoad.js (TD-20)
 * Cluster coordination infrastructure for RebalancePolicy
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert');
const { PeerLoadGossip, defaultLoadSampler, KEY_PREFIX, BUCKET_KEY, TS_ZSET_KEY } = require('../../src/cluster/peerLoad');

// Mock Redis client
function createMockRedis() {
  const store = new Map();
  const expirations = new Map();
  // Bucket-schema state: peer-loads-bucket HASH + peer-load-ts ZSET.
  // Both are siblings of `store` here so tests can introspect either
  // legacy or bucket writes through the same mock surface.
  const bucket = new Map(); // nodeId → JSON-encoded payload
  const zset = new Map();   // member → score

  return {
    connected: true,
    client: {
      hSet: mock.fn(async (key, payloadOrField, value) => {
        // node-redis hSet has two shapes:
        //   hSet(key, { field: val, ... }) — bulk fields on a HASH
        //   hSet(key, field, val)          — single field on a HASH
        // Legacy peerLoad code uses the bulk form for `peer-load:<nodeId>`;
        // bucket peerLoad code uses the single-field form for
        // `peer-loads-bucket` → <nodeId> → JSON payload.
        if (typeof payloadOrField === 'object' && payloadOrField !== null) {
          store.set(key, { ...payloadOrField });
        } else {
          const existing = store.get(key) || {};
          existing[payloadOrField] = value;
          store.set(key, existing);
        }
      }),
      hGetAll: mock.fn(async (key) => {
        return store.get(key) || null;
      }),
      hDel: mock.fn(async (key, fieldOrFields) => {
        const h = store.get(key);
        if (!h) return 0;
        const fields = Array.isArray(fieldOrFields) ? fieldOrFields : [fieldOrFields];
        let n = 0;
        for (const f of fields) {
          if (Object.prototype.hasOwnProperty.call(h, f)) {
            delete h[f];
            n++;
          }
        }
        return n;
      }),
      zAdd: mock.fn(async (key, entry) => {
        // node-redis zAdd accepts {score, value} or [{score, value}, ...].
        const entries = Array.isArray(entry) ? entry : [entry];
        if (!zset.has(key)) zset.set(key, new Map());
        const m = zset.get(key);
        for (const e of entries) m.set(e.value, e.score);
      }),
      zRem: mock.fn(async (key, memberOrMembers) => {
        const m = zset.get(key);
        if (!m) return 0;
        const members = Array.isArray(memberOrMembers) ? memberOrMembers : [memberOrMembers];
        let n = 0;
        for (const member of members) if (m.delete(member)) n++;
        return n;
      }),
      zRangeByScore: mock.fn(async (key, min, max) => {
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
      }),
      del: mock.fn(async (key) => {
        store.delete(key);
        expirations.delete(key);
      }),
      expire: mock.fn(async (key, seconds) => {
        expirations.set(key, seconds);
      }),
      keys: mock.fn(async (pattern) => {
        const regex = new RegExp('^' + pattern.replace('*', '.*') + '$');
        return Array.from(store.keys()).filter(k => regex.test(k));
      }),
    },
    _store: store,
    _expirations: expirations,
    _bucket: bucket,
    _zset: zset,
  };
}

describe('PeerLoadGossip', () => {
  describe('constructor', () => {
    it('requires nodeId', () => {
      assert.throws(() => new PeerLoadGossip(), /nodeId is required/);
      assert.throws(() => new PeerLoadGossip({}), /nodeId is required/);
    });

    it('accepts minimal config', () => {
      const gossip = new PeerLoadGossip({ nodeId: 'node-1' });
      assert.strictEqual(gossip.nodeId, 'node-1');
      assert.strictEqual(gossip.intervalMs, 5000);
      assert.strictEqual(gossip.staleAfterMs, 30000);
    });

    it('allows custom intervals', () => {
      const gossip = new PeerLoadGossip({
        nodeId: 'node-1',
        intervalMs: 10000,
        staleAfterMs: 60000,
      });
      assert.strictEqual(gossip.intervalMs, 10000);
      assert.strictEqual(gossip.staleAfterMs, 60000);
    });

    it('calculates TTL as 3x stale window', () => {
      const gossip = new PeerLoadGossip({ nodeId: 'node-1', staleAfterMs: 30000 });
      assert.strictEqual(gossip._ttlSeconds, 90); // 30000 / 1000 * 3
    });

    it('sets correct Redis key', () => {
      const gossip = new PeerLoadGossip({ nodeId: 'test-node' });
      assert.strictEqual(gossip._key, `${KEY_PREFIX}test-node`);
    });
  });

  describe('start() and stop()', () => {
    let redisMock;
    let gossip;

    beforeEach(() => {
      redisMock = createMockRedis();
      gossip = new PeerLoadGossip({
        redisMesh: redisMock,
        nodeId: 'node-1',
        intervalMs: 100, // fast interval for testing
      });
    });

    afterEach(async () => {
      if (gossip) {
        await gossip.stop();
      }
    });

    it('requires loadSampler function', () => {
      assert.throws(() => gossip.start(), /loadSampler must be a function/);
      assert.throws(() => gossip.start('not-a-function'), /loadSampler must be a function/);
    });

    it('publishes immediately on start', async () => {
      const sampler = () => ({ egressBps: 1000, channelCount: 5, cpuPct: 25 });
      gossip.start(sampler);

      // Give time for immediate tick
      await new Promise(resolve => setTimeout(resolve, 10));

      // Dual-write: one HSET on the legacy per-pod key, one on the new
      // bucket. Both are required during rollout so the bucket is warm
      // before operators flip PEER_LOAD_USE_BUCKET.
      assert.strictEqual(redisMock.client.hSet.mock.calls.length, 2);

      // Legacy write — bulk-field form on peer-load:<nodeId>.
      const [legacyKey, legacyPayload] = redisMock.client.hSet.mock.calls[0].arguments;
      assert.strictEqual(legacyKey, `${KEY_PREFIX}node-1`);
      assert.strictEqual(legacyPayload.egressBps, '1000');
      assert.strictEqual(legacyPayload.channelCount, '5');
      assert.strictEqual(legacyPayload.cpuPct, '25');
      assert.ok(Number(legacyPayload.ts) > 0);

      // Bucket write — single-field form on peer-loads-bucket, value is a
      // JSON-encoded payload matching the legacy shape.
      const [bucketKey, bucketField, bucketJson] = redisMock.client.hSet.mock.calls[1].arguments;
      assert.strictEqual(bucketKey, BUCKET_KEY);
      assert.strictEqual(bucketField, 'node-1');
      const bucketPayload = JSON.parse(bucketJson);
      assert.strictEqual(bucketPayload.egressBps, '1000');
      assert.strictEqual(bucketPayload.channelCount, '5');
      assert.strictEqual(bucketPayload.cpuPct, '25');
      assert.ok(Number(bucketPayload.ts) > 0);

      // Bucket freshness ZSET should have been touched with the same ts.
      assert.strictEqual(redisMock.client.zAdd.mock.calls.length, 1);
      const [zsetKey, zsetEntry] = redisMock.client.zAdd.mock.calls[0].arguments;
      assert.strictEqual(zsetKey, TS_ZSET_KEY);
      assert.strictEqual(zsetEntry.value, 'node-1');
      assert.ok(zsetEntry.score > 0);
    });

    it('publishes periodically', async () => {
      let callCount = 0;
      const sampler = () => {
        callCount++;
        return { egressBps: callCount * 100, channelCount: callCount, cpuPct: 10 };
      };

      gossip.start(sampler);
      await new Promise(resolve => setTimeout(resolve, 250)); // 2-3 ticks at 100ms interval

      assert.ok(callCount >= 2, `expected at least 2 calls, got ${callCount}`);
    });

    it('sets TTL on publish', async () => {
      const sampler = () => ({ egressBps: 500, channelCount: 2, cpuPct: 15 });
      gossip.start(sampler);

      await new Promise(resolve => setTimeout(resolve, 10));

      assert.strictEqual(redisMock.client.expire.mock.calls.length, 1);
      const [key, ttl] = redisMock.client.expire.mock.calls[0].arguments;
      assert.strictEqual(key, `${KEY_PREFIX}node-1`);
      assert.strictEqual(ttl, 90); // 30000ms * 3 / 1000
    });

    it('stop() clears interval and deletes key', async () => {
      const sampler = () => ({ egressBps: 100, channelCount: 1, cpuPct: 5 });
      gossip.start(sampler);

      await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(gossip.timer, 'timer should be set');

      await gossip.stop();

      assert.strictEqual(gossip.timer, null);
      assert.strictEqual(redisMock.client.del.mock.calls.length, 1);
      assert.strictEqual(redisMock.client.del.mock.calls[0].arguments[0], `${KEY_PREFIX}node-1`);
    });

    it('stop() is idempotent', async () => {
      const sampler = () => ({ egressBps: 100, channelCount: 1, cpuPct: 5 });
      gossip.start(sampler);

      await gossip.stop();
      await gossip.stop(); // should not throw

      assert.strictEqual(gossip.timer, null);
    });

    it('handles sampler errors gracefully', async () => {
      const sampler = () => {
        throw new Error('sampler explosion');
      };

      gossip.start(sampler);
      await new Promise(resolve => setTimeout(resolve, 10));

      // Should not crash; publish should not have been called
      assert.strictEqual(redisMock.client.hSet.mock.calls.length, 0);
    });

    it('no-ops when Redis not connected', async () => {
      const disconnectedGossip = new PeerLoadGossip({
        redisMesh: { connected: false, client: null },
        nodeId: 'node-2',
      });

      const sampler = () => ({ egressBps: 100, channelCount: 1, cpuPct: 5 });
      disconnectedGossip.start(sampler); // should not throw
      await disconnectedGossip.stop(); // should not throw

      assert.strictEqual(disconnectedGossip.timer, null);
    });

    it('coerces malformed samples to safe values', async () => {
      const sampler = () => ({ egressBps: 'not-a-number', channelCount: null, cpuPct: undefined });
      gossip.start(sampler);

      await new Promise(resolve => setTimeout(resolve, 10));

      const [, payload] = redisMock.client.hSet.mock.calls[0].arguments;
      assert.strictEqual(payload.egressBps, '0');
      assert.strictEqual(payload.channelCount, '0');
      assert.strictEqual(payload.cpuPct, '0');
    });
  });

  describe('getPeerLoadMap()', () => {
    let redisMock;
    let gossip;

    beforeEach(() => {
      redisMock = createMockRedis();
      gossip = new PeerLoadGossip({
        redisMesh: redisMock,
        nodeId: 'node-1',
        staleAfterMs: 30000,
      });
    });

    it('returns empty map when Redis not connected', async () => {
      const disconnectedGossip = new PeerLoadGossip({
        redisMesh: null,
        nodeId: 'node-2',
      });

      const map = await disconnectedGossip.getPeerLoadMap();
      assert.strictEqual(map.size, 0);
    });

    it('returns peer load for all live nodes', async () => {
      const now = Date.now();
      redisMock._store.set(`${KEY_PREFIX}node-a`, {
        egressBps: '1000',
        channelCount: '5',
        cpuPct: '25',
        ts: String(now - 1000),
      });
      redisMock._store.set(`${KEY_PREFIX}node-b`, {
        egressBps: '2000',
        channelCount: '10',
        cpuPct: '50',
        ts: String(now - 2000),
      });

      const map = await gossip.getPeerLoadMap();

      assert.strictEqual(map.size, 2);
      // sessionCount is the new Block 14 field; legacy entries that pre-date
      // it (i.e. don't carry the key) decode as 0 via Number(undefined) → 0.
      // localConsumers/localProducers/pipedProducers/pipeCount/activeChannels
      // are the topology-enrichment fields (hub#topology-enrich) — same
      // forward-compat decode (missing key → 0).
      assert.deepStrictEqual(map.get('node-a'), {
        egressBps: 1000,
        channelCount: 5,
        sessionCount: 0,
        cpuPct: 25,
        localConsumers: 0,
        localProducers: 0,
        pipedProducers: 0,
        pipeCount: 0,
        activeChannels: 0,
        ts: now - 1000,
      });
      assert.deepStrictEqual(map.get('node-b'), {
        egressBps: 2000,
        channelCount: 10,
        sessionCount: 0,
        cpuPct: 50,
        localConsumers: 0,
        localProducers: 0,
        pipedProducers: 0,
        pipeCount: 0,
        activeChannels: 0,
        ts: now - 2000,
      });
    });

    it('filters stale entries', async () => {
      const now = Date.now();
      redisMock._store.set(`${KEY_PREFIX}node-fresh`, {
        egressBps: '1000',
        channelCount: '5',
        cpuPct: '25',
        ts: String(now - 5000), // 5 seconds ago (fresh)
      });
      redisMock._store.set(`${KEY_PREFIX}node-stale`, {
        egressBps: '2000',
        channelCount: '10',
        cpuPct: '50',
        ts: String(now - 35000), // 35 seconds ago (stale with 30s threshold)
      });

      const map = await gossip.getPeerLoadMap();

      assert.strictEqual(map.size, 1);
      assert.ok(map.has('node-fresh'));
      assert.ok(!map.has('node-stale'));
    });

    it('skips entries with missing ts', async () => {
      redisMock._store.set(`${KEY_PREFIX}node-no-ts`, {
        egressBps: '1000',
        channelCount: '5',
        cpuPct: '25',
        // ts missing
      });

      const map = await gossip.getPeerLoadMap();
      assert.strictEqual(map.size, 0);
    });

    it('skips entries with invalid ts', async () => {
      redisMock._store.set(`${KEY_PREFIX}node-bad-ts`, {
        egressBps: '1000',
        channelCount: '5',
        cpuPct: '25',
        ts: 'not-a-timestamp',
      });

      const map = await gossip.getPeerLoadMap();
      assert.strictEqual(map.size, 0);
    });

    it('handles keys() error gracefully', async () => {
      redisMock.client.keys = mock.fn(async () => {
        throw new Error('Redis keys failed');
      });

      const map = await gossip.getPeerLoadMap();
      assert.strictEqual(map.size, 0);
    });

    it('handles hGetAll() error gracefully', async () => {
      const now = Date.now();
      redisMock._store.set(`${KEY_PREFIX}node-1`, {
        egressBps: '1000',
        channelCount: '5',
        cpuPct: '25',
        ts: String(now),
      });

      redisMock.client.hGetAll = mock.fn(async () => {
        throw new Error('hGetAll failed');
      });

      const map = await gossip.getPeerLoadMap();
      assert.strictEqual(map.size, 0);
    });
  });

  describe('peerLoadProvider()', () => {
    let redisMock;
    let gossip;

    beforeEach(() => {
      redisMock = createMockRedis();
      gossip = new PeerLoadGossip({
        redisMesh: redisMock,
        nodeId: 'node-1',
      });
    });

    it('returns Map<nodeId, compositeCostScore>', async () => {
      const now = Date.now();
      // peerLoadProvider now returns a weighted composite:
      //   (egressBps + sessionCount*1000 + channelCount*5000) * (1 + cpuPct/100*5)
      // Both peers below have sessionCount=0 (legacy entries pre-Block-14
      // didn't carry that field, which Number()→0); they still produce
      // valid composite scores ordered by total cost.
      redisMock._store.set(`${KEY_PREFIX}node-a`, {
        egressBps: '5000',
        channelCount: '10',
        cpuPct: '30',
        ts: String(now),
      });
      redisMock._store.set(`${KEY_PREFIX}node-b`, {
        egressBps: '3000',
        channelCount: '5',
        cpuPct: '20',
        ts: String(now),
      });

      const loadMap = await gossip.peerLoadProvider();

      assert.ok(loadMap instanceof Map);
      assert.strictEqual(loadMap.size, 2);
      // node-a: (5000 + 0*1000 + 10*5000) * (1 + 30/100*5) = 55000 * 2.5 = 137500
      // node-b: (3000 + 0*1000 + 5*5000)  * (1 + 20/100*5) = 28000 * 2.0 = 56000
      assert.strictEqual(loadMap.get('node-a'), 137500);
      assert.strictEqual(loadMap.get('node-b'), 56000);
      assert.ok(loadMap.get('node-a') > loadMap.get('node-b'),
        'higher-load node should rank higher');
    });

    it('returns empty map when Redis not connected', async () => {
      const disconnectedGossip = new PeerLoadGossip({
        redisMesh: null,
        nodeId: 'node-2',
      });

      const loadMap = await disconnectedGossip.peerLoadProvider();
      assert.strictEqual(loadMap.size, 0);
    });
  });
});

describe('defaultLoadSampler', () => {
  it('returns zeros for deps fields when deps is missing', () => {
    const sample = defaultLoadSampler();
    assert.strictEqual(sample.egressBps, 0);
    assert.strictEqual(sample.channelCount, 0);
    assert.ok(typeof sample.cpuPct === 'number' && sample.cpuPct >= 0 && sample.cpuPct <= 100);
  });

  it('returns zeros for deps fields when deps is empty object', () => {
    const sample = defaultLoadSampler({});
    assert.strictEqual(sample.egressBps, 0);
    assert.strictEqual(sample.channelCount, 0);
    assert.ok(typeof sample.cpuPct === 'number' && sample.cpuPct >= 0 && sample.cpuPct <= 100);
  });

  it('aggregates egressBps from transportManager array', () => {
    const deps = {
      transportManager: {
        getProducerStats: () => [
          { egressBps: 1000 },
          { egressBps: 2000 },
          { egressBps: 1500 },
        ],
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.egressBps, 4500);
  });

  it('handles single number from transportManager', () => {
    const deps = {
      transportManager: {
        getProducerStats: () => 5000,
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.egressBps, 5000);
  });

  it('handles bitrate field fallback', () => {
    const deps = {
      transportManager: {
        getProducerStats: () => [
          { bitrate: 1000 },
          { bytesPerSec: 2000 },
        ],
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.egressBps, 3000);
  });

  it('handles object format from transportManager', () => {
    const deps = {
      transportManager: {
        getProducerStats: () => ({
          producer1: { egressBps: 1000 },
          producer2: { egressBps: 2000 },
        }),
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.egressBps, 3000);
  });

  it('gets channelCount from channelOwnership', () => {
    const deps = {
      channelOwnership: {
        list: () => ['arn1', 'arn2', 'arn3'],
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.channelCount, 3);
  });

  it('handles missing channelOwnership gracefully', () => {
    const deps = {
      channelOwnership: null,
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.channelCount, 0);
  });

  it('calculates cpuPct from os.loadavg()', () => {
    // Can't mock os.loadavg directly, but we can verify the field exists
    const sample = defaultLoadSampler({});
    assert.ok(typeof sample.cpuPct === 'number');
    assert.ok(sample.cpuPct >= 0 && sample.cpuPct <= 100);
  });

  it('handles transportManager errors gracefully', () => {
    const deps = {
      transportManager: {
        getProducerStats: () => {
          throw new Error('stats explosion');
        },
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.egressBps, 0);
  });

  it('handles channelOwnership errors gracefully', () => {
    const deps = {
      channelOwnership: {
        list: () => {
          throw new Error('list explosion');
        },
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.channelCount, 0);
  });

  it('produces complete sample with all deps wired', () => {
    const deps = {
      transportManager: {
        getProducerStats: () => [{ egressBps: 1000 }, { egressBps: 2000 }],
      },
      channelOwnership: {
        list: () => ['arn1', 'arn2'],
      },
    };

    const sample = defaultLoadSampler(deps);
    assert.strictEqual(sample.egressBps, 3000);
    assert.strictEqual(sample.channelCount, 2);
    assert.ok(typeof sample.cpuPct === 'number');
  });
});
