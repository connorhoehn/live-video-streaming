/**
 * Integration tests for GET /api/cluster/singletons.
 *
 * Validates:
 *   1. SingletonManager.snapshot() output shape (per-pod + cluster-wide)
 *   2. HTTP handler proxies snapshot to JSON with stable shape
 *   3. Empty/no-manager → returns empty groups[] (not 500)
 *   4. Redis-unreachable → currentOwner/leaseExpiresAt null, no throw
 *   5. Split-brain visibility: isLocalLeader=true while currentOwner is
 *      a different pod — surfaced gracefully (not papered over)
 *   6. CORS headers + Cache-Control no-cache
 *
 * Run with: node test/api-cluster-singletons.test.js
 */

'use strict';

const assert = require('assert');
const singletonsHandler = require('../src/api/cluster/singletons');
const SingletonManager = require('../src/cluster/singletons');

// ── Test doubles ────────────────────────────────────────────────────────

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    setHeader(k, v) { headers[k] = v; },
    getHeader(k) { return headers[k]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    _headers: headers,
  };
  return res;
}
const makeReq = () => ({ method: 'GET', url: '/api/cluster/singletons' });

// In-memory Redis client mock — supports just .get() with a controllable
// store. throwOn lets us simulate Redis errors.
function mockRedisClient({ store = {}, throwOn = null } = {}) {
  return {
    async get(key) {
      if (throwOn && throwOn(key)) throw new Error('redis EHOSTUNREACH');
      return store[key] ?? null;
    },
  };
}

// Lightweight LeasedKVLock stand-in — only the methods SingletonManager
// + snapshot() touch. Lets us drive leader / non-leader / running states
// without spinning up a real Redis.
function makeFakeLock({ ownerId, leader = false }) {
  return {
    ownerId,
    isLeader: () => leader,
    async start() { return leader; },
    async stop() {},
  };
}

// Pre-seed a SingletonManager with synthetic leases so snapshot() can be
// exercised without start(). Bypasses the construction-time path that
// would require channelRedis + workers.
function makeManagerWithLeases({ nodeId = 'sfu-test', ttlMs = 15000, channelRedis = null, leases = [] }) {
  const mgr = new SingletonManager({ nodeId, ttlMs, channelRedis });
  for (const { groupId, ownerId, leader, running } of leases) {
    mgr._leases.set(groupId, {
      lock: makeFakeLock({ ownerId, leader }),
      worker: { start() {}, stop() {} },
      claimTimer: null,
      running,
    });
  }
  return mgr;
}

// ── SingletonManager.snapshot() ─────────────────────────────────────────

async function testSnapshotEmptyWhenNoLeases() {
  const mgr = makeManagerWithLeases({ leases: [] });
  const snap = await mgr.snapshot();
  assert.equal(snap.nodeId, 'sfu-test');
  assert.equal(snap.ttlMs, 15000);
  assert.deepStrictEqual(snap.groups, []);
}

async function testSnapshotReadsLocalState() {
  const mgr = makeManagerWithLeases({
    leases: [
      { groupId: 'recording-gc',  ownerId: 'sfu-test:recording-gc',  leader: true,  running: true },
      { groupId: 'channel-reaper', ownerId: 'sfu-test:channel-reaper', leader: false, running: false },
    ],
  });
  const snap = await mgr.snapshot();
  assert.equal(snap.groups.length, 2);
  const rg = snap.groups.find((g) => g.group === 'recording-gc');
  const cr = snap.groups.find((g) => g.group === 'channel-reaper');
  assert.equal(rg.isLocalLeader, true);
  assert.equal(rg.workerRunning, true);
  assert.equal(rg.myOwnerId, 'sfu-test:recording-gc');
  assert.equal(cr.isLocalLeader, false);
  assert.equal(cr.workerRunning, false);
}

async function testSnapshotPopulatesCurrentOwnerFromRedis() {
  const channelRedis = {
    connected: true,
    client: mockRedisClient({
      store: {
        'singleton:recording-gc': JSON.stringify({ owner: 'sfu-test:recording-gc', expiresAt: 2_000_000_000_000 }),
      },
    }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const snap = await mgr.snapshot();
  const rg = snap.groups[0];
  assert.equal(rg.currentOwner, 'sfu-test:recording-gc');
  assert.equal(rg.leaseExpiresAt, new Date(2_000_000_000_000).toISOString());
}

async function testSnapshotSurfacesSplitBrainCleanly() {
  // The pod thinks it's leader (isLocalLeader=true) but Redis says
  // a DIFFERENT pod holds the lease. Endpoint surfaces both — does NOT
  // paper over the disagreement. This is the operator's "is there a
  // split-brain risk?" signal.
  const channelRedis = {
    connected: true,
    client: mockRedisClient({
      store: {
        'singleton:recording-gc': JSON.stringify({ owner: 'sfu-other:recording-gc', expiresAt: 2_000_000_000_000 }),
      },
    }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const snap = await mgr.snapshot();
  const rg = snap.groups[0];
  assert.equal(rg.isLocalLeader, true,  'this pod believes it is leader');
  assert.equal(rg.currentOwner, 'sfu-other:recording-gc',
    'but Redis reports a different owner — split-brain visible');
}

async function testSnapshotRedisUnreachableLeavesFieldsNull() {
  const channelRedis = {
    connected: true,
    client: mockRedisClient({ throwOn: () => true }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const snap = await mgr.snapshot();
  const rg = snap.groups[0];
  assert.equal(rg.currentOwner, null);
  assert.equal(rg.leaseExpiresAt, null);
  assert.equal(rg.isLocalLeader, true, 'local state still readable when Redis fails');
}

async function testSnapshotRedisKeyMissingLeavesFieldsNull() {
  const channelRedis = {
    connected: true,
    client: mockRedisClient({ store: {} }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: false, running: false },
    ],
  });
  const snap = await mgr.snapshot();
  assert.equal(snap.groups[0].currentOwner, null);
  assert.equal(snap.groups[0].leaseExpiresAt, null);
}

async function testSnapshotRedisDisconnectedSkipsLookup() {
  const channelRedis = {
    connected: false,
    client: mockRedisClient({ throwOn: () => true }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: false, running: false },
    ],
  });
  const snap = await mgr.snapshot();
  assert.equal(snap.groups[0].currentOwner, null,
    'disconnected channelRedis: lookup is skipped (not attempted)');
}

async function testSnapshotHandlesMalformedRedisValue() {
  const channelRedis = {
    connected: true,
    client: mockRedisClient({
      store: { 'singleton:recording-gc': 'not-json-at-all{' },
    }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const snap = await mgr.snapshot();
  // Malformed → defensive null, no throw.
  assert.equal(snap.groups[0].currentOwner, null);
}

// ── Handler ──────────────────────────────────────────────────────────────

async function testHandlerReturnsSnapshotJson() {
  const mgr = makeManagerWithLeases({
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const res = makeRes();
  await singletonsHandler({ singletonManager: mgr })(makeReq(), res);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body, 'response body present');
  assert.equal(res.body.nodeId, 'sfu-test');
  assert.equal(res.body.ttlMs, 15000);
  assert.equal(res.body.groups.length, 1);
  assert.equal(res.body.groups[0].group, 'recording-gc');
  assert.ok(typeof res.body.ts === 'string' && res.body.ts.length > 0,
    'ts ISO string present');
}

async function testHandlerNoManagerReturnsEmptyGroups() {
  const res = makeRes();
  await singletonsHandler({})(makeReq(), res);
  assert.equal(res.statusCode, 200, 'missing manager is NOT a 500 — return empty');
  assert.deepStrictEqual(res.body.groups, []);
  assert.equal(res.body.nodeId, null);
}

async function testHandlerManagerLackingSnapshotMethodReturnsEmpty() {
  // Defensive — an older SingletonManager build without snapshot() must
  // not crash the endpoint.
  const res = makeRes();
  await singletonsHandler({ singletonManager: {} })(makeReq(), res);
  assert.equal(res.statusCode, 200);
  assert.deepStrictEqual(res.body.groups, []);
}

async function testHandlerSnapshotThrowsReturns500() {
  const brokenMgr = {
    async snapshot() { throw new Error('snapshot broke'); },
  };
  const res = makeRes();
  await singletonsHandler({ singletonManager: brokenMgr })(makeReq(), res);
  assert.equal(res.statusCode, 500);
  assert.ok(res.body && typeof res.body.error === 'string');
}

async function testHandlerSetsCorsAndNoCache() {
  const mgr = makeManagerWithLeases({ leases: [] });
  const res = makeRes();
  await singletonsHandler({ singletonManager: mgr })(makeReq(), res);
  assert.equal(res.getHeader('Access-Control-Allow-Origin'), '*');
  assert.equal(res.getHeader('Cache-Control'), 'no-cache');
}

// ── Driver ───────────────────────────────────────────────────────────────

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

(async () => {
  const results = [
    await run('snapshot — empty when no leases',                                  testSnapshotEmptyWhenNoLeases),
    await run('snapshot — reads local isLocalLeader + workerRunning + myOwnerId', testSnapshotReadsLocalState),
    await run('snapshot — populates currentOwner + leaseExpiresAt from Redis',    testSnapshotPopulatesCurrentOwnerFromRedis),
    await run('snapshot — surfaces split-brain (local leader vs Redis owner)',    testSnapshotSurfacesSplitBrainCleanly),
    await run('snapshot — Redis unreachable: nulls, no throw',                    testSnapshotRedisUnreachableLeavesFieldsNull),
    await run('snapshot — Redis key missing: currentOwner null',                  testSnapshotRedisKeyMissingLeavesFieldsNull),
    await run('snapshot — channelRedis.connected=false skips Redis lookup',       testSnapshotRedisDisconnectedSkipsLookup),
    await run('snapshot — malformed Redis JSON: defensive null, no throw',        testSnapshotHandlesMalformedRedisValue),
    await run('handler — returns snapshot JSON with ts',                           testHandlerReturnsSnapshotJson),
    await run('handler — missing singletonManager returns empty groups (200)',     testHandlerNoManagerReturnsEmptyGroups),
    await run('handler — manager without snapshot() returns empty groups (200)',   testHandlerManagerLackingSnapshotMethodReturnsEmpty),
    await run('handler — snapshot() throws → 500 with error message',              testHandlerSnapshotThrowsReturns500),
    await run('handler — sets CORS Allow-Origin * and Cache-Control no-cache',     testHandlerSetsCorsAndNoCache),
  ];
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})();
