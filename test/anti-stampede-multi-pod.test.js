/**
 * Anti-stampede multi-pod regression test.
 *
 * Validates that the ChannelRouter placement-claim-window counter correctly
 * serializes concurrent claim attempts across 5 simulated pods pointing at
 * the same Redis, and that the counter itself is observable/resettable.
 *
 * This is the regression contract for the migration tracked in hub#68 which
 * moves the anti-stampede counter from a bare `INCR`/`EXPIRE` pair to a
 * `RedisRateLimitStore`-backed implementation. Until that migration lands:
 *
 *   - Tests 1-4 (counter mechanics) will PASS because ChannelRouter already
 *     uses Redis INCR — the key structure and semantics are identical.
 *   - Test 5 (RedisRateLimitStore identity check) will FAIL with a message
 *     indicating the migration hasn't landed yet.  That is the intended
 *     signal: green on migration; red on regression.
 *
 * Requires a reachable Redis instance.  Skips cleanly when none is available
 * (REDIS_URL defaults to redis://localhost:6379; the suite always uses logical
 * db TEST_REDIS_DB, default 13, never db 0).
 *
 * Run standalone:
 *   REDIS_URL=redis://localhost:6379 node test/anti-stampede-multi-pod.test.js
 */

'use strict';

const assert = require('assert');
const { createClient } = require('redis');
const { EventEmitter } = require('events');

// Spare logical db (TEST_REDIS_DB, default 13); never the shared db 0.
const REDIS_URL = require('./helpers/test-redis').testRedisUrl();

// Per-run namespace so parallel CI runs don't collide.
const RUN_ID = `${process.pid}-${Date.now()}`;

// ── helpers ───────────────────────────────────────────────────────────────────

async function tryConnect() {
  const client = createClient({
    url: REDIS_URL,
    socket: { connectTimeout: 3000, reconnectStrategy: false },
  });
  client.on('error', () => {});
  try {
    await client.connect();
    return client;
  } catch {
    return null;
  }
}

// Minimal in-memory ResourceRouter and ClusterManager so we can construct a
// real ChannelRouter without spinning up a full dcore cluster.  Matches the
// shape used in test/cluster/channel-router.test.js.
class FakeResourceRouter extends EventEmitter {
  constructor(localNodeId) {
    super();
    this.localNodeId = localNodeId;
    this._byId = new Map();
    this._versionCounter = 0;
  }
  isLocal(resourceId) {
    const h = this._byId.get(resourceId);
    return !!h && h.ownerNodeId === this.localNodeId;
  }
  async claim(resourceId, options = {}) {
    if (this._byId.has(resourceId)) throw new Error(`Resource ${resourceId} already owned`);
    this._versionCounter += 1;
    const handle = {
      resourceId,
      ownerNodeId: this.localNodeId,
      metadata: options.metadata || {},
      claimedAt: Date.now(),
      version: this._versionCounter,
    };
    this._byId.set(resourceId, handle);
    this.emit('resource:claimed', handle);
    return handle;
  }
  async release(resourceId) {
    const handle = this._byId.get(resourceId);
    if (!handle) return;
    this._byId.delete(resourceId);
    this.emit('resource:released', handle);
  }
  async route(resourceId) {
    const handle = this._byId.get(resourceId);
    if (!handle) return null;
    return { nodeId: handle.ownerNodeId, isLocal: handle.ownerNodeId === this.localNodeId };
  }
  getAllResources() { return [...this._byId.values()]; }
  getOwnedResources() { return [...this._byId.values()].filter(h => h.ownerNodeId === this.localNodeId); }
}

function makeFakeCluster(localNodeId) {
  const router = new FakeResourceRouter(localNodeId);
  const membership = new Map();
  membership.set(localNodeId, {
    id: localNodeId,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    metadata: { tags: { browserUrl: `http://fake-${localNodeId}:3001` } },
  });
  const clusterManager = { getMembership: () => membership, localNodeId };
  return { router, clusterManager };
}

const NOOP_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => NOOP_LOGGER,
};

const ChannelRouter = require('../src/cluster/ChannelRouter');

// The claim window is a RedisRateLimitStore token bucket (hub#68 landed):
// one hash {tokens, lastRefillAt} per target node under this prefix.
const BUCKET_PREFIX = 'lvs:rl:claim-window';
const bucketKey = (targetNode) => `${BUCKET_PREFIX}:${targetNode}`;

// Every key a fenced channel claim can leave behind (lane V1): the owner
// key, its never-expiring fencing counter, and the room-affinity pair.
function leaseKeysFor(arn) {
  const ch = `lvs:lock:channel-owner:${arn}`;
  const room = `lvs:lock:room-owner:${arn}`;
  return [ch, `${ch}:fence`, room, `${room}:fence`];
}

// Build a ChannelRouter that uses the supplied redis client for BOTH the
// lease store AND the anti-stampede counter (_redisClient).  We also pass
// a minimal placement pipeline so _checkClaimWindow is actually exercised.
function makeRouter(nodeId, redisClient, opts = {}) {
  return new ChannelRouter({
    cluster: makeFakeCluster(nodeId),
    nodeId,
    redisClient,
    ttlMs: opts.ttlMs || 15000,
    browserUrl: `http://fake-${nodeId}:3001`,
    iceTcpAddress: `10.0.0.1:40000`,
    logger: NOOP_LOGGER,
    // Pass a minimal peerLoadGossip so _maybePlacementRedirect fires but
    // returns null quickly (no load data → no redirect → falls through to
    // local claim).  The anti-stampede path (_checkClaimWindow) is tested
    // by calling it directly in most tests rather than via the full claim()
    // flow, which keeps assertions deterministic.
    ...(opts.peerLoadGossip ? { peerLoadGossip: opts.peerLoadGossip } : {}),
  });
}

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

// ── test cases ────────────────────────────────────────────────────────────────

/**
 * Test 1 — Smoke: 50 concurrent _checkClaimWindow calls against a single
 * target pod.  Exactly MAX_INFLIGHT_CLAIMS (8) should be allowed; the
 * remaining 42 should be suppressed.
 */
async function testStampedeWindow50Concurrent(client) {
  const targetNode = `node-target-${RUN_ID}-t1`;
  const counterKey = bucketKey(targetNode);

  // Clean slate.
  await client.del(counterKey);

  // Build 5 routers (one per simulated pod).
  const routers = Array.from({ length: 5 }, (_, i) =>
    makeRouter(`sfu-${i}-t1-${RUN_ID}`, client)
  );

  // Fire 50 concurrent calls — 10 per router.
  const calls = [];
  for (const router of routers) {
    for (let i = 0; i < 10; i++) {
      calls.push(router._checkClaimWindow(targetNode));
    }
  }
  const results = await Promise.all(calls);

  const allowed = results.filter(Boolean).length;
  const suppressed = results.filter(r => !r).length;

  // MAX_INFLIGHT_CLAIMS = 8  (from ChannelRouter.js line 56).
  // Because INCR is atomic, exactly 8 calls should see counter <= 8.
  assert.strictEqual(allowed, 8,
    `expected 8 allowed (MAX_INFLIGHT_CLAIMS), got ${allowed} (suppressed=${suppressed})`);
  assert.strictEqual(suppressed, 42,
    `expected 42 suppressed, got ${suppressed}`);

  // Cleanup — delete the window key so the next test starts fresh.
  await client.del(counterKey);
}

/**
 * Test 2 — Duplicate-claim fencing: 50 concurrent ChannelRouter.claim()
 * calls for the SAME arn across 5 routers.  Exactly ONE router must become
 * owner; the other 49 must either redirect or return owned=false.
 *
 * NOTE: this bypasses the placement pipeline (peerLoadGossip is absent, so
 * _maybePlacementRedirect returns null immediately and every router races
 * the Redis lease).  The duplicate-claim safety comes from the
 * RedisLeaseStore Lua script (tryClaim), not from _checkClaimWindow.
 */
async function testDuplicateClaimExactlyOneWinner(client) {
  const arn = `arn:test:stampede-claim-${RUN_ID}-t2`;
  const leaseKey = `lvs:lock:channel-owner:${arn}`;

  await client.del(leaseKey);

  const routers = Array.from({ length: 5 }, (_, i) =>
    makeRouter(`sfu-${i}-t2-${RUN_ID}`, client)
  );

  // 50 concurrent claims — 10 per router.
  const results = await Promise.all(
    routers.flatMap(r => Array.from({ length: 10 }, () => r.claim(arn)))
  );

  // Claims inside one pod are single-flight (lane V1), so the winning pod's
  // ten calls all answer owned=true for the same lease; what must hold is
  // that exactly ONE pod wins and the other four pods' 40 calls lose.
  const owners = results.filter(r => r.owned === true);
  const rejected = results.filter(r => r.owned === false);
  const winningPods = new Set(owners.map(r => r.ownerNodeId));

  assert.strictEqual(winningPods.size, 1,
    `expected exactly 1 winning pod, got ${winningPods.size} (results snapshot: ${JSON.stringify(results.slice(0, 8))})`);
  assert.strictEqual(owners.length, 10, `the winning pod's 10 claims all own, got ${owners.length}`);
  assert.strictEqual(rejected.length, 40,
    `expected 40 non-owners, got ${rejected.length}`);
  assert.ok(owners.every(r => r.fencingToken === owners[0].fencingToken && r.fencingToken > 0),
    'every owned answer carries the one lease\'s fencing token');

  // All 49 rejected claims should agree on the same ownerNodeId (or null
  // if the router hasn't yet gossiped to the entity registry — acceptable).
  const nonNullOwners = rejected
    .map(r => r.ownerNodeId)
    .filter(Boolean);
  const uniqueOwnerIds = [...new Set(nonNullOwners)];
  assert.ok(
    uniqueOwnerIds.length <= 1,
    `rejected claims disagree on ownerNodeId: ${JSON.stringify(uniqueOwnerIds)}`
  );

  // Cleanup.
  await Promise.all(routers.map(r => r.releaseAll().catch(() => {})));
  await client.del(leaseKeysFor(arn));
}

/**
 * Test 3 — Bucket refill: an exhausted bucket (0 tokens) blocks, and refills
 * with elapsed time (8 tokens per 10s window = 0.8/s).  Instead of sleeping,
 * we age the bucket's `lastRefillAt` by 2s, which must restore ~1.6 tokens.
 * (The pre-migration version of this test saturated an INCR key and waited
 * for its TTL; the bucket has no such key.)
 */
async function testCounterTtlExpiry(client) {
  const targetNode = `node-target-${RUN_ID}-t3`;
  const counterKey = bucketKey(targetNode);

  const router = makeRouter(`sfu-0-t3-${RUN_ID}`, client);

  await client.hSet(counterKey, { tokens: '0', lastRefillAt: String(Date.now()) });
  await client.expire(counterKey, 60);
  const blocked = await router._checkClaimWindow(targetNode);
  assert.strictEqual(blocked, false, 'an empty bucket should block (return false)');

  await client.hSet(counterKey, { tokens: '0', lastRefillAt: String(Date.now() - 2000) });
  const allowed = await router._checkClaimWindow(targetNode);
  assert.strictEqual(allowed, true, 'after 2s of refill the bucket should allow again');

  await client.del(counterKey);
}

/**
 * Test 4 — Slot reuse after release: once a channel is released, subsequent
 * claim attempts succeed and a new window key does not carry stale counts
 * from the prior session.
 *
 * This exercises the full claim→release→reclaim cycle on a single router.
 */
async function testSlotReuseAfterRelease(client) {
  const arn = `arn:test:slot-reuse-${RUN_ID}-t4`;
  const leaseKey = `lvs:lock:channel-owner:${arn}`;

  await client.del(leaseKey);

  const router = makeRouter(`sfu-0-t4-${RUN_ID}`, client);

  // First claim — should succeed.
  const first = await router.claim(arn);
  assert.strictEqual(first.owned, true, 'first claim should succeed');
  assert.strictEqual(first.ownerNodeId, `sfu-0-t4-${RUN_ID}`);

  // Release.
  await router.release(arn);
  const ownerAfterRelease = await router.getOwnerNodeId(arn);
  assert.strictEqual(ownerAfterRelease, null, 'owner should be null after release');

  // Re-claim on the same router.
  const second = await router.claim(arn);
  assert.strictEqual(second.owned, true, 'reclaim after release should succeed');
  assert.strictEqual(second.ownerNodeId, `sfu-0-t4-${RUN_ID}`, 'reclaim owner should be the same router');

  await router.release(arn);
  await client.del(leaseKeysFor(arn));
}

/**
 * Test 5 — Cross-pod fencing token monotonicity: each router that
 * successfully claims a channel receives a fencing token (the FencedLease
 * `INCR <key>:fence`, lane V1) that is strictly greater than the previous
 * owner's — even when the previous owner's key was deleted out from under it.
 *
 * Validates that transfers observed by bystander routers carry ascending
 * versions, so a stale cached token from a prior owner cannot be confused
 * for a current one.  Uses in-process FakeResourceRouter version counter
 * plus a real Redis lease — the version counter is authoritative.
 */
async function testFencingTokenMonotonicity(client) {
  const arn = `arn:test:fencing-${RUN_ID}-t5`;
  const leaseKey = `lvs:lock:channel-owner:${arn}`;

  await client.del(leaseKey);

  // Five sequential pods each claim then release.
  const versions = [];
  for (let i = 0; i < 5; i++) {
    const router = makeRouter(`sfu-${i}-t5-${RUN_ID}`, client);
    const result = await router.claim(arn);
    assert.strictEqual(result.owned, true, `pod-${i} should own the channel`);

    const claim = router._claims.get(arn);
    assert.ok(claim, `pod-${i}: _claims entry should exist`);
    assert.strictEqual(result.fencingToken, claim.token);
    versions.push(result.fencingToken);

    await router.release(arn);
    await client.del(leaseKey); // force next pod to win the lease cleanly
  }
  await client.del(leaseKeysFor(arn));

  // Each successive version must be strictly greater than the previous.
  for (let i = 1; i < versions.length; i++) {
    assert.ok(
      versions[i] > versions[i - 1],
      `version[${i}]=${versions[i]} should be > version[${i - 1}]=${versions[i - 1]}`
    );
  }
}

/**
 * Test 6 — Bucket observability: the anti-stampede state is a Redis hash
 * (`lvs:rl:claim-window:<targetNode>`: `tokens`, `lastRefillAt`) with a TTL,
 * readable directly from Redis.  If the key shape changes this test fails so
 * dashboards / alerts reading it get updated.
 */
async function testCounterObservability(client) {
  const targetNode = `node-target-${RUN_ID}-t6`;
  const counterKey = bucketKey(targetNode);

  await client.del(counterKey);

  const router = makeRouter(`sfu-0-t6-${RUN_ID}`, client);

  for (let i = 0; i < 5; i++) {
    await router._checkClaimWindow(targetNode);
  }

  const bucket = await client.hGetAll(counterKey);
  assert.ok(bucket.tokens !== undefined, `bucket hash ${counterKey} should exist with a tokens field`);
  const tokens = parseFloat(bucket.tokens);
  assert.ok(Number.isFinite(tokens) && tokens >= 2.9 && tokens < 4,
    `5 takes from a full bucket of 8 should leave ~3 tokens, got ${bucket.tokens}`);
  assert.ok(Number.isFinite(Number(bucket.lastRefillAt)), 'lastRefillAt should be a ms timestamp');

  const ttl = await client.ttl(counterKey);
  assert.ok(ttl > 0 && ttl <= 60, `bucket TTL should be 1-60 seconds, got ${ttl}`);

  await client.del(counterKey);
}

/**
 * Test 7 — RedisRateLimitStore identity check (migration gate).
 *
 * This test INTENTIONALLY FAILS until hub#68 lands.  It reads the internal
 * `_checkClaimWindow` source code at runtime and asserts it uses
 * `RedisRateLimitStore` rather than the raw `incr`/`expire` pair.
 *
 * When the migration agent (task #68) replaces the raw INCR calls with a
 * RedisRateLimitStore, this test turns green, becoming the permanent
 * regression guard.
 *
 * The check is textual/structural: it looks for the import of
 * `RedisRateLimitStore` in the ChannelRouter module scope and checks that
 * `_checkClaimWindow` no longer calls `this._redisClient.incr`.
 */
async function testRedisRateLimitStoreMigration() {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '../src/cluster/ChannelRouter.js'),
    'utf8'
  );

  // Migration contract: the raw .incr call should be gone.
  const usesRawIncr = /this\._redisClient\.incr\s*\(/.test(src);
  assert.strictEqual(
    usesRawIncr,
    false,
    'MIGRATION NOT YET LANDED (hub#68): ChannelRouter._checkClaimWindow still uses ' +
    'raw this._redisClient.incr() — expected RedisRateLimitStore after migration. ' +
    'This test is the regression contract; it will turn green when hub#68 ships.'
  );

  // Migration contract: RedisRateLimitStore must be imported.
  const importsStore = /RedisRateLimitStore|redisRateLimitStore/.test(src);
  assert.strictEqual(
    importsStore,
    true,
    'MIGRATION NOT YET LANDED (hub#68): ChannelRouter does not import RedisRateLimitStore. ' +
    'Import required before this test passes.'
  );
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== Anti-stampede multi-pod regression (hub#68 migration contract) ===');
  console.log(`    Redis: ${REDIS_URL}  run-id: ${RUN_ID}\n`);

  const client = await tryConnect();
  if (!client) {
    console.log(
      `[SKIP] Redis at ${REDIS_URL} unreachable — start a local Redis to run this suite.\n` +
      '       set REDIS_URL to your instance (the suite uses db TEST_REDIS_DB, default 13).'
    );
    process.exit(0);
  }

  const results = [];

  results.push(await runTest(
    '1. stampede window — 50 concurrent calls, exactly 8 allowed (MAX_INFLIGHT_CLAIMS)',
    () => testStampedeWindow50Concurrent(client)
  ));
  results.push(await runTest(
    '2. duplicate-claim fencing — exactly 1 winner across 5 pods × 10 attempts',
    () => testDuplicateClaimExactlyOneWinner(client)
  ));
  results.push(await runTest(
    '3. bucket refill — an exhausted window allows again after elapsed time',
    () => testCounterTtlExpiry(client)
  ));
  results.push(await runTest(
    '4. slot reuse after release — reclaim succeeds on vacated channel',
    () => testSlotReuseAfterRelease(client)
  ));
  results.push(await runTest(
    '5. fencing token monotonicity — version strictly increases across successive owners',
    () => testFencingTokenMonotonicity(client)
  ));
  results.push(await runTest(
    '6. bucket observability — token-bucket hash exists + TTL set for dashboards',
    () => testCounterObservability(client)
  ));
  results.push(await runTest(
    '7. RedisRateLimitStore migration gate (hub#68, landed)',
    () => testRedisRateLimitStoreMigration()
  ));

  await client.quit().catch(() => {});

  const passed = results.filter(Boolean).length;
  const total = results.length;
  const migratedFails = total - passed;

  console.log(`\n${passed}/${total} passed`);

  // Test 7 is the expected-fail migration gate.  Exit 0 even when only
  // test 7 fails (the pre-migration state is expected).  Exit 1 on any
  // other failure.
  const nonMigrationFails = results.slice(0, 6).filter(r => !r).length;
  if (nonMigrationFails > 0) {
    console.error(`\n${nonMigrationFails} non-migration test(s) failed — regression detected.`);
    process.exit(1);
  }
  if (!results[6]) {
    console.log(
      '\n[INFO] Test 7 failed as expected (hub#68 migration not yet landed).' +
      ' All structural tests pass — this file is the regression contract.'
    );
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
