/**
 * Unit tests for the cluster-aware dead-pod SREM sweep on RoomMembership.
 *
 * The sweep periodically reconciles `lvs:room-viewers:<arn>` SETs against
 * the cluster's ALIVE membership: any pod ID in a viewer SET that is no
 * longer in `coordination.getMembers()` is SREMed. This complements the
 * lazy GC on read (which only fires for arns currently being looked up) by
 * also clearing ghosts for cold arns whose readers have moved on.
 *
 * Contract under test (from the agent A4 brief):
 *   - Method:  `_runClusterSweep()` (async, side-effect only)
 *   - Flag:    env `RM_DEAD_POD_SWEEP_ENABLED` (default off)
 *   - Scan:    Redis SCAN over `lvs:room-viewers:*` with bounded COUNT=100
 *   - Action:  SREM dead pods (NOT in ALIVE) from each per-arn SET
 *   - Metric:  `sfu_room_membership_dead_pod_evicted_total{node_id}` counter
 *   - Safety:  empty ALIVE membership ⇒ skip (don't evict everything on a
 *              gossip blip); throws caught + warn-logged.
 *
 * If A4's implementation lands under a different method name, tests will
 * fail fast with a clear "method missing" message and we'll re-thread.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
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

// Capturing metrics shim. Counter `sfu_room_membership_dead_pod_evicted_total`
// is expected to be labeled by `node_id`. We accept either prom-client-style
// `metrics.counter(...).inc(n, { node_id })` OR a direct `metrics.inc(name, n,
// labels)` surface; tests assert via the aggregate `totalEvicted` counter.
function makeMetrics() {
  let total = 0;
  const labelsSeen = [];
  const counter = {
    inc(arg1, arg2) {
      // Support both .inc(n) and .inc(n, labels) and .inc(labels, n).
      let n = 1;
      let labels = null;
      if (typeof arg1 === 'number') { n = arg1; labels = arg2 || null; }
      else if (arg1 && typeof arg1 === 'object') { labels = arg1; n = typeof arg2 === 'number' ? arg2 : 1; }
      total += n;
      if (labels) labelsSeen.push(labels);
    },
    labels() { return counter; }, // chainable prom-client-ish
    get() { return total; },
  };
  return {
    counter,
    _labelsSeen: labelsSeen,
    get totalEvicted() { return total; },
    reset() { total = 0; labelsSeen.length = 0; },
    // Generic name-keyed surface RoomMembership might use; we route everything
    // for `sfu_room_membership_dead_pod_evicted_total` back into the counter.
    inc(name, n, labels) {
      if (name === 'sfu_room_membership_dead_pod_evicted_total') {
        counter.inc(n || 1, labels);
      }
    },
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────

const ARN_A = 'arn:aws:ivs:us-west-2:111:channel/aaa';
const ARN_B = 'arn:aws:ivs:us-west-2:111:channel/bbb';
const ARN_C = 'arn:aws:ivs:us-west-2:111:channel/ccc';

function setKey(arn) { return `${KEY_SET_PREFIX}${arn}`; }

// Pick the sweep method name, tolerating slight naming drift from agent 4A.
// Probe order matches the brief: `_runClusterSweep` first.
function resolveSweepMethod(rm) {
  const candidates = [
    '_runClusterSweep',
    'runClusterSweep',
    '_clusterSweep',
    'clusterSweep',
    '_sweepDeadPods',
    'sweepDeadPods',
  ];
  for (const name of candidates) {
    if (typeof rm[name] === 'function') return { name, fn: rm[name].bind(rm) };
  }
  return null;
}

// Build a RoomMembership wired with the test doubles. We pass metrics and
// coordination via constructor opts — A4's implementation may consume them
// either via constructor or via setters; the test will route through the
// `setX` setters if available.
function makeRM({ redis, coordination, metrics, log, nodeId = 'sfu1' }) {
  const opts = { redis, nodeId, ttlSec: 60, log };
  if (coordination) opts.coordination = coordination;
  if (metrics) opts.metrics = metrics;
  const rm = new RoomMembership(opts);
  // Late-binding setter aliases — non-throwing if absent.
  if (coordination && typeof rm.setCoordination === 'function') rm.setCoordination(coordination);
  if (metrics && typeof rm.setMetrics === 'function') rm.setMetrics(metrics);
  return rm;
}

// Convenience: seed `lvs:room-viewers:<arn>` with a set of pod IDs.
async function seedViewerSet(redis, arn, pods) {
  await redis.client.sAdd(setKey(arn), pods);
}

// Skip-or-fail handler when 4A's method isn't present yet. We fail-clean
// with a precise message so the orchestrator sees "blocked on A4" not a
// confusing assertion mismatch.
function requireSweep(rm) {
  const resolved = resolveSweepMethod(rm);
  if (!resolved) {
    assert.fail(
      'BLOCKED_ON_A4: RoomMembership has no cluster-sweep method ' +
      '(probed _runClusterSweep / runClusterSweep / _clusterSweep / ' +
      'clusterSweep / _sweepDeadPods / sweepDeadPods). Re-thread when ' +
      'A4 lands the implementation.'
    );
  }
  return resolved;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('RoomMembership cluster sweep', () => {
  let redis;
  let coordination;
  let metrics;
  let log;
  let rm;
  const origFlag = process.env.RM_DEAD_POD_SWEEP_ENABLED;

  beforeEach(() => {
    redis = makeFakeRedis();
    coordination = makeFakeCoordination(['pod-A', 'pod-B']);
    metrics = makeMetrics();
    log = makeLog();
    delete process.env.RM_DEAD_POD_SWEEP_ENABLED;
    rm = makeRM({ redis, coordination, metrics: metrics.counter, log: log.log });
    // Also surface the metrics handle on a conventional name in case A4's
    // impl reads it via a metrics namespace rather than a single counter.
    if (typeof rm.setMetrics === 'function') rm.setMetrics(metrics);
  });

  afterEach(() => {
    if (origFlag === undefined) delete process.env.RM_DEAD_POD_SWEEP_ENABLED;
    else process.env.RM_DEAD_POD_SWEEP_ENABLED = origFlag;
  });

  it('flag OFF (default): sweep is a no-op even when dead pods exist', async () => {
    // Flag explicitly absent (default off). Seed a SET with dead pods.
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-DEAD-1', 'pod-DEAD-2']);
    coordination.setAlive(['pod-A', 'pod-B']);

    const { fn } = requireSweep(rm);
    await fn();

    const after = await redis.client.sMembers(setKey(ARN_A));
    assert.deepStrictEqual(after.sort(), ['pod-A', 'pod-DEAD-1', 'pod-DEAD-2'].sort(),
      'flag-off sweep must leave the SET untouched');
    assert.strictEqual(metrics.totalEvicted, 0, 'no evictions counted when flag is off');
  });

  it('flag ON + ALIVE={pod-A,pod-B} + SET={pod-A,pod-C,pod-D}: SREMs C and D, keeps A', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setAlive(['pod-A', 'pod-B']);
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-C', 'pod-D']);

    const { fn } = requireSweep(rm);
    await fn();

    const after = await redis.client.sMembers(setKey(ARN_A));
    assert.deepStrictEqual(after, ['pod-A'], 'only ALIVE members survive');
    assert.strictEqual(metrics.totalEvicted, 2, 'counter incremented by eviction count (2)');
  });

  it('flag ON + all SET members alive: no SREMs, counter unchanged', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setAlive(['pod-A', 'pod-B', 'pod-C']);
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-B']);
    await seedViewerSet(redis, ARN_B, ['pod-C']);

    const { fn } = requireSweep(rm);
    await fn();

    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(), ['pod-A', 'pod-B']);
    assert.deepStrictEqual(await redis.client.sMembers(setKey(ARN_B)), ['pod-C']);
    assert.strictEqual(metrics.totalEvicted, 0, 'no evictions when every member is alive');
  });

  it('flag ON + empty ALIVE (gossip blip): defensive — does NOT evict everything', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setAlive([]); // simulate a transient gossip blip
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-B', 'pod-C']);

    const { fn } = requireSweep(rm);
    await fn();

    const after = await redis.client.sMembers(setKey(ARN_A));
    assert.deepStrictEqual(after.sort(), ['pod-A', 'pod-B', 'pod-C'].sort(),
      'empty ALIVE must skip the sweep — never mass-evict on a membership blackout');
    assert.strictEqual(metrics.totalEvicted, 0);
  });

  it('SCAN cursor pagination: processes both batches across cursors', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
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

    const { fn } = requireSweep(rm);
    await fn();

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
    assert.strictEqual(metrics.totalEvicted, 3, 'pod-X + pod-Y + pod-Z = 3 evictions across batches');
  });

  it('SCAN is bounded with COUNT=100 and MATCH=lvs:room-viewers:*', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setAlive(['pod-A']);
    await seedViewerSet(redis, ARN_A, ['pod-A']);

    redis.client.setScanScript([{ cursor: '0', keys: [setKey(ARN_A)] }]);

    const { fn } = requireSweep(rm);
    await fn();

    assert.ok(redis.client._scanCalls.length >= 1, 'scan should have been called');
    const opts = redis.client._scanCalls[0].opts || {};
    // node-redis v5 shape: scan(cursor, { MATCH, COUNT }).
    assert.strictEqual(opts.MATCH, 'lvs:room-viewers:*',
      'sweep must scope SCAN to the viewer-SET prefix');
    assert.strictEqual(opts.COUNT, 100,
      'sweep must bound SCAN COUNT to 100 per the contract');
  });

  it('coordination throws mid-sweep: caught, warn-logged, no crash', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setThrow(new Error('cluster adapter not started'));
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X']);

    const { fn } = requireSweep(rm);
    // Must NOT throw.
    await fn();

    // SET untouched — sweep aborted before it could SREM.
    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(),
      ['pod-A', 'pod-X'].sort());
    assert.ok(log.calls.warn.length >= 1, 'should have warn-logged the failure');
    assert.strictEqual(metrics.totalEvicted, 0);
  });

  it('Redis SCAN throws mid-sweep: caught, warn-logged, no crash', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setAlive(['pod-A']);
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X']);
    redis.client.setScanScript([new Error('redis EPIPE')]);

    const { fn } = requireSweep(rm);
    await fn();

    // SET untouched, no crash, warn fired.
    assert.deepStrictEqual((await redis.client.sMembers(setKey(ARN_A))).sort(),
      ['pod-A', 'pod-X'].sort());
    assert.ok(log.calls.warn.length >= 1, 'should have warn-logged the SCAN failure');
    assert.strictEqual(metrics.totalEvicted, 0);
  });

  it('counter sfu_room_membership_dead_pod_evicted_total increments by eviction count', async () => {
    process.env.RM_DEAD_POD_SWEEP_ENABLED = 'true';
    coordination.setAlive(['pod-A']);
    // 4 dead pods across 2 arns.
    await seedViewerSet(redis, ARN_A, ['pod-A', 'pod-X', 'pod-Y']);  // 2 dead
    await seedViewerSet(redis, ARN_B, ['pod-A', 'pod-Z', 'pod-W']);  // 2 dead

    const { fn } = requireSweep(rm);
    await fn();

    assert.strictEqual(metrics.totalEvicted, 4,
      'counter must reflect cumulative dead-pod evictions across all arns');
    // Counter MUST be labeled by node_id when the impl uses prom-client labels.
    // If A4's impl uses the labeled form, we'll see node_id='sfu1' in the seen
    // labels; if it uses the unlabeled form, labelsSeen stays empty — both are
    // contract-compliant as long as the total matches. We only assert that
    // any labels we DO see carry the local node_id.
    for (const labels of metrics._labelsSeen) {
      if (labels.node_id !== undefined) {
        assert.strictEqual(labels.node_id, 'sfu1',
          'evicted-counter labels must carry the local node_id, not the dead pod');
      }
    }
  });
});
