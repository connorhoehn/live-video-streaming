/**
 * Unit tests for src/cluster/RoomMembership.js.
 *
 * Uses an in-memory shim that implements the subset of node-redis used
 * by RoomMembership (sAdd / sRem / sMembers / setEx / del / exists).
 * Mirrors the MockRedis pattern in test/ViewerTracker.test.js — same
 * style, same level of fidelity (no protocol-level emulation, just
 * functional behavior + a simulateExpiry hook for the lazy-GC test).
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const RoomMembership = require('../../src/cluster/RoomMembership');

// In-memory shim. Strings and Sets live in the same map keyed by name,
// distinguished by value type — that's all RoomMembership cares about.
function makeFakeClient() {
  const store = new Map();         // key -> Set<string> | string
  const expirations = new Map();   // key -> epoch-ms (informational only)
  return {
    _store: store,
    _expirations: expirations,
    async sAdd(key, member) {
      let s = store.get(key);
      if (!(s instanceof Set)) { s = new Set(); store.set(key, s); }
      if (Array.isArray(member)) {
        let added = 0;
        for (const m of member) { if (!s.has(m)) { s.add(m); added++; } }
        return added;
      }
      const had = s.has(member);
      s.add(member);
      return had ? 0 : 1;
    },
    async sRem(key, member) {
      const s = store.get(key);
      if (!(s instanceof Set)) return 0;
      if (Array.isArray(member)) {
        let removed = 0;
        for (const m of member) { if (s.delete(m)) removed++; }
        if (s.size === 0) store.delete(key);
        return removed;
      }
      const had = s.delete(member);
      if (s.size === 0) store.delete(key);
      return had ? 1 : 0;
    },
    async sMembers(key) {
      const s = store.get(key);
      if (!(s instanceof Set)) return [];
      return Array.from(s);
    },
    async setEx(key, ttl, value) {
      store.set(key, value);
      expirations.set(key, Date.now() + ttl * 1000);
    },
    async del(key) {
      const had = store.has(key);
      store.delete(key);
      expirations.delete(key);
      return had ? 1 : 0;
    },
    async exists(key) {
      return store.has(key) ? 1 : 0;
    },
    // getViewerPodsForArn pipelines its tombstone EXISTS checks through
    // multi(); exec() resolves to the raw reply array, like node-redis. Each
    // queued EXISTS goes through client.exists so tests that override it
    // still see their override (a throw fails the whole pipeline).
    multi() {
      const client = this;
      const queued = [];
      const pipe = {
        exists(key) { queued.push(key); return pipe; },
        async exec() { return Promise.all(queued.map((key) => client.exists(key))); },
      };
      return pipe;
    },
    // Test helper used by the lazy-GC test.
    simulateExpiry(key) {
      store.delete(key);
      expirations.delete(key);
    },
  };
}

// Mirror RedisMeshState's surface area used by RoomMembership: `.client`
// and `.connected`. Tests flip `.connected` to exercise the no-op path.
function makeFakeRedis() {
  return {
    client: makeFakeClient(),
    connected: true,
  };
}

// Silent logger — RoomMembership's only side effect on error paths is
// warn-logging, and our tests assert behavior not log content. Stubbing
// keeps the test output clean.
const silentLog = { warn() {}, info() {}, debug() {}, child() { return silentLog; } };

const ARN_A = 'arn:aws:ivs:us-west-2:111:channel/aaa';
const ARN_B = 'arn:aws:ivs:us-west-2:111:channel/bbb';

describe('RoomMembership', () => {
  let redis;
  let rm;

  beforeEach(() => {
    redis = makeFakeRedis();
    rm = new RoomMembership({ redis, nodeId: 'sfu1', ttlSec: 60, log: silentLog });
  });

  describe('markPodHasViewerForArn', () => {
    it('adds the pod to the per-arn SET and writes a tombstone', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');

      const set = redis.client._store.get(`lvs:room-viewers:${ARN_A}`);
      assert.ok(set instanceof Set, 'SET key should hold a Set');
      assert.ok(set.has('sfu1'));

      const tomb = redis.client._store.get(`lvs:room-viewer:${ARN_A}:sfu1`);
      assert.strictEqual(tomb, '1');
    });

    it('refreshes the tombstone TTL on repeated mark calls', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      const firstExpiry = redis.client._expirations.get(`lvs:room-viewer:${ARN_A}:sfu1`);
      assert.ok(firstExpiry);

      await new Promise((r) => setTimeout(r, 5));
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      const secondExpiry = redis.client._expirations.get(`lvs:room-viewer:${ARN_A}:sfu1`);
      assert.ok(secondExpiry >= firstExpiry, 'TTL should advance on refresh');
    });

    it('writes the tombstone with EX = ttlSec * 2', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      const expiry = redis.client._expirations.get(`lvs:room-viewer:${ARN_A}:sfu1`);
      const now = Date.now();
      // ttlSec=60 ⇒ EX=120s. Allow a healthy fudge for test scheduling jitter.
      assert.ok(expiry - now > 110 * 1000);
      assert.ok(expiry - now <= 121 * 1000);
    });

    it('supports multiple pods on the same arn', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.markPodHasViewerForArn(ARN_A, 'sfu2');
      await rm.markPodHasViewerForArn(ARN_A, 'sfu3');

      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 3);
      assert.ok(pods.has('sfu1'));
      assert.ok(pods.has('sfu2'));
      assert.ok(pods.has('sfu3'));
    });

    it('keeps arns isolated from each other', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.markPodHasViewerForArn(ARN_B, 'sfu2');

      const podsA = await rm.getViewerPodsForArn(ARN_A);
      const podsB = await rm.getViewerPodsForArn(ARN_B);
      assert.deepStrictEqual([...podsA], ['sfu1']);
      assert.deepStrictEqual([...podsB], ['sfu2']);
    });

    it('is a no-op when redis is not connected (fail-open)', async () => {
      redis.connected = false;
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      assert.strictEqual(redis.client._store.size, 0);
    });

    it('is a no-op when arn or podId is falsy', async () => {
      await rm.markPodHasViewerForArn('', 'sfu1');
      await rm.markPodHasViewerForArn(ARN_A, '');
      await rm.markPodHasViewerForArn(null, null);
      assert.strictEqual(redis.client._store.size, 0);
    });

    it('swallows redis errors and does not throw', async () => {
      redis.client.sAdd = async () => { throw new Error('redis down'); };
      // Must not throw.
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
    });
  });

  describe('unmarkPodHasViewerForArn', () => {
    it('removes the pod from the SET and drops the tombstone', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');

      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 0);
      assert.strictEqual(redis.client._store.get(`lvs:room-viewer:${ARN_A}:sfu1`), undefined);
    });

    it('is idempotent — multiple unmarks of the same pod are safe', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 0);
    });

    it('only removes the target pod from a multi-pod SET', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.markPodHasViewerForArn(ARN_A, 'sfu2');
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');

      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 1);
      assert.ok(pods.has('sfu2'));
      assert.ok(!pods.has('sfu1'));
    });

    it('is a no-op when redis is not connected', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      redis.connected = false;
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');
      // Underlying SET still has the entry — write path skipped.
      redis.connected = true;
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.ok(pods.has('sfu1'));
    });

    it('swallows redis errors and does not throw', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      redis.client.sRem = async () => { throw new Error('redis down'); };
      await rm.unmarkPodHasViewerForArn(ARN_A, 'sfu1');
    });
  });

  describe('getViewerPodsForArn', () => {
    it('returns an empty Set for an arn with no marks', async () => {
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.ok(pods instanceof Set);
      assert.strictEqual(pods.size, 0);
    });

    it('returns the live pod set', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.markPodHasViewerForArn(ARN_A, 'sfu2');
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.deepStrictEqual([...pods].sort(), ['sfu1', 'sfu2']);
    });

    it('lazy-GCs pods whose tombstones have expired', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.markPodHasViewerForArn(ARN_A, 'sfu2');

      // Simulate sfu1's tombstone expiring (e.g. pod crashed, missed two
      // refresh windows). The SET still has the membership — lazy GC on
      // the next read should drop it.
      redis.client.simulateExpiry(`lvs:room-viewer:${ARN_A}:sfu1`);

      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 1);
      assert.ok(pods.has('sfu2'));
      assert.ok(!pods.has('sfu1'));

      // The lazy-GC SREM is fire-and-forget; give it a tick to land before
      // asserting the SET shrank.
      await new Promise((r) => setImmediate(r));
      const setNow = redis.client._store.get(`lvs:room-viewers:${ARN_A}`);
      assert.ok(setNow instanceof Set);
      assert.ok(!setNow.has('sfu1'), 'expired pod should be SREMed from the SET');
    });

    it('returns an empty Set when redis is not connected', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      redis.connected = false;
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 0);
    });

    it('returns an empty Set on redis read errors (fail-open)', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      redis.client.sMembers = async () => { throw new Error('redis down'); };
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 0);
    });

    it('treats per-key exists() failures as "still alive" (over-fan vs strand)', async () => {
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      await rm.markPodHasViewerForArn(ARN_A, 'sfu2');
      // sfu1's tombstone probe throws; sfu2's works normally.
      redis.client.exists = async (key) => {
        if (key.endsWith(':sfu1')) throw new Error('probe failed');
        return redis.client._store.has(key) ? 1 : 0;
      };
      const pods = await rm.getViewerPodsForArn(ARN_A);
      assert.ok(pods.has('sfu1'), 'should keep sfu1 on probe failure');
      assert.ok(pods.has('sfu2'));
    });

    it('returns an empty Set when arn is falsy', async () => {
      const pods = await rm.getViewerPodsForArn(null);
      assert.strictEqual(pods.size, 0);
    });
  });

  describe('close', () => {
    it('marks subsequent writes as no-ops', async () => {
      await rm.close();
      await rm.markPodHasViewerForArn(ARN_A, 'sfu1');
      assert.strictEqual(redis.client._store.size, 0);
    });

    it('is idempotent', async () => {
      await rm.close();
      await rm.close();
      await rm.close();
    });
  });

  describe('constructor defaults', () => {
    it('falls back to ttlSec=60 when omitted', () => {
      const r = new RoomMembership({ redis, nodeId: 'sfu1', log: silentLog });
      assert.strictEqual(r.ttlSec, 60);
    });

    it('falls back to ttlSec=60 when given a non-positive value', () => {
      const r = new RoomMembership({ redis, nodeId: 'sfu1', ttlSec: 0, log: silentLog });
      assert.strictEqual(r.ttlSec, 60);
      const r2 = new RoomMembership({ redis, nodeId: 'sfu1', ttlSec: -10, log: silentLog });
      assert.strictEqual(r2.ttlSec, 60);
    });

    it('does not crash when constructed with no args', () => {
      const r = new RoomMembership();
      assert.strictEqual(r.ttlSec, 60);
    });

    it('mark/unmark are no-ops when constructed with no redis', async () => {
      const r = new RoomMembership({ nodeId: 'sfu1', log: silentLog });
      await r.markPodHasViewerForArn(ARN_A, 'sfu1');
      const pods = await r.getViewerPodsForArn(ARN_A);
      assert.strictEqual(pods.size, 0);
    });
  });
});
