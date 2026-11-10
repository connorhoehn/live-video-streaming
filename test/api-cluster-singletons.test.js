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

// In-memory node-redis client — just what FencedLeaseStore.read() sends
// through sendCommand(): GET of the lease key (a plain owner string) and its
// PTTL. throwOn(cmd, key) simulates Redis errors.
function mockRedisClient({ store = {}, throwOn = null } = {}) {
  return {
    async sendCommand([cmd, key]) {
      if (throwOn && throwOn(cmd, key)) throw new Error('redis EHOSTUNREACH');
      const row = store[key];
      if (cmd === 'GET') return row ? row.owner : null;
      if (cmd === 'PTTL') return row ? row.pttl : -2;
      throw new Error(`mockRedisClient: unexpected ${cmd}`);
    },
  };
}

// A held fenced lease, as FencedLeaseStore.acquire() hands back: only
// isLive() is read by isLeader()/snapshot().
const liveLease = () => ({ isLive: () => true, async release() {} });

// Pre-seed a SingletonManager with group entries in the shape start() builds
// ({ owner, lease, token, worker, running, ... }) so snapshot() can be
// exercised without start() and its claim timers. With channelRedis, the
// lease store is the one start() would build on it.
function makeManagerWithLeases({ nodeId = 'sfu-test', ttlMs = 15000, channelRedis = null, leases = [] }) {
  const mgr = new SingletonManager({ nodeId, ttlMs, channelRedis });
  if (channelRedis) mgr._store = mgr._buildRedisStore();
  for (const { groupId, ownerId, leader, running, token = 7 } of leases) {
    mgr._leases.set(groupId, {
      owner: ownerId,
      lease: leader ? liveLease() : null,
      token: leader ? token : null,
      worker: { start() {}, stop() {} },
      claimTimer: null,
      running,
      claiming: null,
      failing: 0,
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
      { groupId: 'recording-gc',  ownerId: 'sfu-test:recording-gc',  leader: true,  running: true, token: 12 },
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
  assert.equal(rg.fencingToken, 12, 'the leader reports its fencing token');
  assert.equal(cr.isLocalLeader, false);
  assert.equal(cr.workerRunning, false);
  assert.equal(cr.fencingToken, null);
}

async function testSnapshotLeaderWhoseLeaseLapsedIsNotLeader() {
  const mgr = makeManagerWithLeases({
    leases: [{ groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true }],
  });
  mgr._leases.get('recording-gc').lease = { isLive: () => false, async release() {} };
  const [rg] = (await mgr.snapshot()).groups;
  assert.equal(rg.isLocalLeader, false, 'a fenced (no longer live) lease is not leadership');
  assert.equal(rg.fencingToken, null);
}

async function testSnapshotPopulatesCurrentOwnerFromRedis() {
  const channelRedis = {
    connected: true,
    client: mockRedisClient({
      store: { 'singleton:recording-gc': { owner: 'sfu-test:recording-gc', pttl: 9000 } },
    }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const before = Date.now();
  const snap = await mgr.snapshot();
  const rg = snap.groups[0];
  assert.equal(rg.currentOwner, 'sfu-test:recording-gc');
  const expires = Date.parse(rg.leaseExpiresAt);
  assert.ok(expires >= before + 9000 && expires <= Date.now() + 9000,
    `leaseExpiresAt is now + the key's PTTL (${rg.leaseExpiresAt})`);
}

async function testSnapshotSurfacesSplitBrainCleanly() {
  // The pod thinks it's leader (isLocalLeader=true) but Redis says
  // a DIFFERENT pod holds the lease. Endpoint surfaces both — does NOT
  // paper over the disagreement. This is the operator's "is there a
  // split-brain risk?" signal.
  const channelRedis = {
    connected: true,
    client: mockRedisClient({
      store: { 'singleton:recording-gc': { owner: 'sfu-other:recording-gc', pttl: 9000 } },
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
  let calls = 0;
  const client = mockRedisClient({ store: { 'singleton:recording-gc': { owner: 'sfu-test:recording-gc', pttl: 9000 } } });
  const send = client.sendCommand;
  client.sendCommand = (args) => { calls += 1; return send(args); };
  const channelRedis = { connected: false, client };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: false, running: false },
    ],
  });
  const snap = await mgr.snapshot();
  assert.equal(snap.groups[0].currentOwner, null,
    'disconnected channelRedis: lookup is skipped (not attempted)');
  assert.equal(calls, 0);
}

async function testSnapshotPttlFailureKeepsOwner() {
  // The owner read worked; only the PTTL read failed. The owner is still
  // reported, the expiry is unknown.
  const channelRedis = {
    connected: true,
    client: mockRedisClient({
      store: { 'singleton:recording-gc': { owner: 'sfu-test:recording-gc', pttl: 9000 } },
      throwOn: (cmd) => cmd === 'PTTL',
    }),
  };
  const mgr = makeManagerWithLeases({
    channelRedis,
    leases: [
      { groupId: 'recording-gc', ownerId: 'sfu-test:recording-gc', leader: true, running: true },
    ],
  });
  const [rg] = (await mgr.snapshot()).groups;
  assert.equal(rg.currentOwner, 'sfu-test:recording-gc');
  assert.equal(rg.leaseExpiresAt, null);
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
    await run('snapshot — a lapsed (fenced) lease is not local leadership',       testSnapshotLeaderWhoseLeaseLapsedIsNotLeader),
    await run('snapshot — populates currentOwner + leaseExpiresAt from Redis',    testSnapshotPopulatesCurrentOwnerFromRedis),
    await run('snapshot — surfaces split-brain (local leader vs Redis owner)',    testSnapshotSurfacesSplitBrainCleanly),
    await run('snapshot — Redis unreachable: nulls, no throw',                    testSnapshotRedisUnreachableLeavesFieldsNull),
    await run('snapshot — Redis key missing: currentOwner null',                  testSnapshotRedisKeyMissingLeavesFieldsNull),
    await run('snapshot — channelRedis.connected=false skips Redis lookup',       testSnapshotRedisDisconnectedSkipsLookup),
    await run('snapshot — PTTL read fails: owner kept, expiry null',              testSnapshotPttlFailureKeepsOwner),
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
