/**
 * Unit tests for the cluster-aware dead-pod SREM sweep on RoomMembership.
 *
 * The sweep periodically reconciles `lvs:room-viewers:<arn>` SETs against
 * the cluster's ALIVE membership: any pod ID in a viewer SET that is no
 * longer in `coordination.getMembers()` is SREMed. This complements the
 * lazy GC on read (which only fires for arns currently being looked up) by
 * also clearing ghosts for cold arns whose readers have moved on.
 *
 * Contract under test:
 *   - Method:  `_runClusterSweep()` (async) returns the tick's
 *              `{ scanned, evicted, errors, completed }`
 *   - Scan:    Redis SCAN over `lvs:room-viewers:*` with bounded COUNT=100
 *   - Action:  SREM dead pods (NOT in ALIVE) from each per-arn SET
 *   - Metric:  `sfu_room_membership_dead_pod_evicted_total{node_id}` in
 *              src/observability/cluster-metrics.js, +1 per eviction,
 *              labelled with this pod's id
 *   - Safety:  empty ALIVE membership ⇒ skip (don't evict everything on a
 *              gossip blip); throws caught + warn-logged.
 *
 * Whether the sweep runs at all is decided where it is wired: app.js
 * registers it as the `room-membership-sweeper` singleton only when
 * RM_DEAD_POD_SWEEP_ENABLED is on, so the method itself is not gated.
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const RoomMembership = require('../../src/cluster/RoomMembership');

const KEY_SET_PREFIX = 'lvs:room-viewers:';

// ── Test doubles ────────────────────────────────────────────────────────────

/**
 * Minimal node-redis client shim. Supports the surface RoomMembership needs
 * (sAdd/sRem/sMembers/setEx/del/exists) plus a scriptable `scan` that the
 * cluster sweep iterates. Scan is scripted as a sequence of `{cursor, keys}`
 * replies so tests can exercise single-shot, multi-batch, and error paths.
 */
function makeFakeClient() {
  const store = new Map(); // key -> Set<string> | string
  const expirations = new Map();
  const scanCalls = [];    // captures each scan(cursor, opts) invocation
  let scanScript = null;   // array of replies OR a function(cursor, opts)=>reply

  return {
    _store: store,
    _expirations: expirations,
    _scanCalls: scanCalls,
    setScanScript(script) { scanScript = script; },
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
    async scan(cursor, opts) {
      scanCalls.push({ cursor, opts });
      if (typeof scanScript === 'function') {
        return scanScript(cursor, opts);
      }
      if (Array.isArray(scanScript) && scanScript.length > 0) {
        const next = scanScript.shift();
        if (next instanceof Error) throw next;
        return next;
      }
      // Default: derive scan output from the in-memory store. Single batch,
      // cursor terminates immediately. Filters by MATCH if provided.
      const pattern = opts && opts.MATCH;
      const all = Array.from(store.keys()).filter((k) => {
        if (!pattern) return true;
        // Very small glob: support trailing '*' only — matches our prefix scan.
        if (pattern.endsWith('*')) return k.startsWith(pattern.slice(0, -1));
        return k === pattern;
      });
      return { cursor: '0', keys: all };
    },
  };
}

function makeFakeRedis() {
  return {
    client: makeFakeClient(),
    connected: true,
  };
}

function makeFakeCoordination(aliveIds) {
  let nextAlive = aliveIds;
  let throwErr = null;
  const calls = [];
  return {
    setAlive(ids) { nextAlive = ids; },
    setThrow(err) { throwErr = err; },
    _calls: calls,
    async getMembers() {
      calls.push(Date.now());
      if (throwErr) throw throwErr;
      // Shape mirrors coordination.getMembers(): { id, host, port, status, ... }
      return nextAlive.map((id) => ({ id, host: 'h', port: 0, status: 'ALIVE' }));
    },
  };
}

// Capturing logger so we can assert warn-on-error without leaking output.
function makeLog() {
  const calls = { warn: [], info: [], debug: [] };
  const log = {
    warn(...a) { calls.warn.push(a); },
    info(...a) { calls.info.push(a); },
    debug(...a) { calls.debug.push(a); },
    child() { return log; },
  };
  return { log, calls };
}

// The eviction counter for one pod, read from the registry the sweep writes
// to. Tests compare before/after since the registry is process-wide.
async function evictedCount(nodeId) {
  const { roomMembershipDeadPodEvictedTotal } = require('../../src/observability/cluster-metrics');
  const { values } = await roomMembershipDeadPodEvictedTotal.get();
  const row = values.find((v) => v.labels.node_id === nodeId);
  return row ? row.value : 0;
}

// ── Helpers ────────────────────────────────────────────────────────────────

const ARN_A = 'arn:aws:ivs:us-west-2:111:channel/aaa';
const ARN_B = 'arn:aws:ivs:us-west-2:111:channel/bbb';
const ARN_C = 'arn:aws:ivs:us-west-2:111:channel/ccc';

function setKey(arn) { return `${KEY_SET_PREFIX}${arn}`; }

// Build a RoomMembership wired with the test doubles.
function makeRM({ redis, coordination, log, nodeId = 'sfu1' }) {
  return new RoomMembership({ redis, nodeId, ttlSec: 60, log, coordination });
}

// Convenience: seed `lvs:room-viewers:<arn>` with a set of pod IDs.
async function seedViewerSet(redis, arn, pods) {
  await redis.client.sAdd(setKey(arn), pods);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('RoomMembership cluster sweep', () => {
  let redis;
  let coordination;
  let log;
  let rm;
  let evictedBefore;
  const evictedNow = async () => (await evictedCount('sfu1')) - evictedBefore;

  beforeEach(async () => {
    redis = makeFakeRedis();
    coordination = makeFakeCoordination(['pod-A', 'pod-B']);
    log = makeLog();
    rm = makeRM({ redis, coordination, log: log.log });
    evictedBefore = await evictedCount('sfu1');
  });

  it('without coordination wired: no-op', async () => {
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-DEAD-1']);
    const bare = makeRM({ redis, coordination: null, log: log.log });
    const delta = await bare._runClusterSweep();
    assert.deepStrictEqual(delta, { scanned: 0, evicted: 0, errors: 0, completed: false });
    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(), ['pod-A', 'pod-DEAD-1']);
  });

  it('ALIVE={pod-A,pod-B} + SET={pod-A,pod-C,pod-D}: SREMs C and D, keeps A', async () => {
    coordination.setAlive(['pod-A', 'pod-B']);
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-C', 'pod-D']);

    const delta = await rm._runClusterSweep();

    const after = await redis.client.sMembers(setKey(ARN_A));
    assert.deepStrictEqual(after, ['pod-A'], 'only ALIVE members survive');
    assert.strictEqual(delta.evicted, 2);
    assert.strictEqual(await evictedNow(), 2, 'counter incremented by eviction count (2)');
  });

  it('all SET members alive: no SREMs, counter unchanged', async () => {
    coordination.setAlive(['pod-A', 'pod-B', 'pod-C']);
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-B']);
    await seedViewerSet(redis, ARN_B, ['pod-C']);

    const delta = await rm._runClusterSweep();

    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(), ['pod-A', 'pod-B']);
    assert.deepStrictEqual(await redis.client.sMembers(setKey(ARN_B)), ['pod-C']);
    assert.strictEqual(delta.evicted, 0);
    assert.strictEqual(await evictedNow(), 0, 'no evictions when every member is alive');
  });

  it('empty ALIVE (gossip blip): defensive — does NOT evict everything', async () => {
    coordination.setAlive([]); // simulate a transient gossip blip
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-B', 'pod-C']);

    const delta = await rm._runClusterSweep();

    const after = await redis.client.sMembers(setKey(ARN_A));
    assert.deepStrictEqual(after.sort(), ['pod-A', 'pod-B', 'pod-C'].sort(),
      'empty ALIVE must skip the sweep — never mass-evict on a membership blackout');
    assert.strictEqual(delta.scanned, 0, 'nothing scanned');
    assert.strictEqual(await evictedNow(), 0);
  });

  it('SCAN cursor pagination: processes both batches across cursors', async () => {
    coordination.setAlive(['pod-A']);
    // Seed three arns. We script SCAN to return them in two batches so the
    // sweep MUST loop on cursor != '0' to see ARN_C.
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X']);
    await seedViewerSet(redis, ARN_B, ['pod-Y']);
    await seedViewerSet(redis, ARN_C, ['pod-Z']);

    redis.client.setScanScript([
      { cursor: '42', keys: [setKey(ARN_A), setKey(ARN_B)] },
      { cursor: '0',  keys: [setKey(ARN_C)] },
    ]);

    const delta = await rm._runClusterSweep();

    // Sweep must have iterated cursor across both batches.
    assert.ok(redis.client._scanCalls.length >= 2,
      `expected ≥2 scan calls for pagination, got ${redis.client._scanCalls.length}`);
    assert.strictEqual(redis.client._scanCalls[0].cursor, '0', 'first scan starts at cursor 0');
    assert.strictEqual(String(redis.client._scanCalls[1].cursor), '42',
      'second scan resumes at the cursor the first batch returned');

    // All three SETs should have only pod-A or be empty.
    assert.deepStrictEqual(await redis.client.sMembers(setKey(ARN_A)), ['pod-A']);
    assert.deepStrictEqual(await redis.client.sMembers(setKey(ARN_B)), []);
    assert.deepStrictEqual(await redis.client.sMembers(setKey(ARN_C)), []);
    assert.strictEqual(delta.completed, true);
    assert.strictEqual(await evictedNow(), 3, 'pod-X + pod-Y + pod-Z = 3 evictions across batches');
  });

  it('SCAN is bounded with COUNT=100 and MATCH=lvs:room-viewers:*', async () => {
    coordination.setAlive(['pod-A']);
    await seedViewerSet(redis, ARN_A, ['pod-A']);

    redis.client.setScanScript([{ cursor: '0', keys: [setKey(ARN_A)] }]);

    await rm._runClusterSweep();

    assert.ok(redis.client._scanCalls.length >= 1, 'scan should have been called');
    const opts = redis.client._scanCalls[0].opts || {};
    // node-redis v5 shape: scan(cursor, { MATCH, COUNT }).
    assert.strictEqual(opts.MATCH, 'lvs:room-viewers:*',
      'sweep must scope SCAN to the viewer-SET prefix');
    assert.strictEqual(opts.COUNT, 100,
      'sweep must bound SCAN COUNT to 100 per the contract');
  });

  it('coordination throws mid-sweep: caught, warn-logged, no crash', async () => {
    coordination.setThrow(new Error('cluster adapter not started'));
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X']);

    // Must NOT throw.
    const delta = await rm._runClusterSweep();
    assert.strictEqual(delta.errors, 1);

    // SET untouched — sweep aborted before it could SREM.
    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(),
      ['pod-A', 'pod-X'].sort());
    assert.ok(log.calls.warn.length >= 1, 'should have warn-logged the failure');
    assert.strictEqual(await evictedNow(), 0);
  });

  it('Redis SCAN throws mid-sweep: caught, warn-logged, no crash', async () => {
    coordination.setAlive(['pod-A']);
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X']);
    // Both SCAN call forms fail (the sweep retries the positional form).
    redis.client.setScanScript([new Error('redis EPIPE'), new Error('redis EPIPE')]);

    const delta = await rm._runClusterSweep();
    assert.strictEqual(delta.errors, 1);

    // SET untouched, no crash, warn fired.
    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(),
      ['pod-A', 'pod-X'].sort());
    assert.ok(log.calls.warn.length >= 1, 'should have warn-logged the SCAN failure');
    assert.strictEqual(await evictedNow(), 0);
  });

  it('counter sfu_room_membership_dead_pod_evicted_total increments by eviction count', async () => {
    coordination.setAlive(['pod-A']);
    // 4 dead pods across 2 arns.
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X', 'pod-Y']);  // 2 dead
    await seedViewerSet(redis, ARN_B, ['pod-A', 'pod-Z', 'pod-W']);  // 2 dead

    const delta = await rm._runClusterSweep();

    assert.strictEqual(delta.evicted, 4);
    assert.strictEqual(await evictedNow(), 4,
      'counter must reflect cumulative dead-pod evictions across all arns');
    // Labelled with the sweeping pod, never the dead pod.
    for (const dead of ['pod-X', 'pod-Y', 'pod-Z', 'pod-W']) {
      assert.strictEqual(await evictedCount(dead), 0);
    }
  });
});
