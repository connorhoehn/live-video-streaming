/**
 * Redis-backed leader-election regression test (hub#994).
 *
 * Safety net for the multi-leader bug class documented in
 * `.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md` — CRDT-mode
 * `cluster.lock.tryAcquire` is local-only, so every process claims
 * leadership for the same singleton group. The fix is a Redis-backed
 * lock; this test asserts the Redis path actually arbitrates.
 *
 * Three `LeasedKVLock` instances with distinct ownerIds share one
 * `lockKey` and one Redis. They call `start()` concurrently. Exactly
 * one wins. After the winner releases, a second can claim.
 *
 * Skips cleanly if `$REDIS_URL` (default redis://localhost:6379) is
 * unreachable — matches the pattern in
 * `test/redis-pubsub-duplicate.test.js`. Not added to
 * `test/run-unit-tests.js` UNIT_TESTS — unit runner explicitly
 * excludes Redis-requiring tests.
 *
 *   REDIS_URL=redis://localhost:6379 node test/cluster/leader-election-redis-regression.test.js
 */

'use strict';

const assert = require('assert');
const { createClient } = require('redis');
const { LeasedKVLock } = require('distributed-core');

// Spare logical db (TEST_REDIS_DB, default 13); never the shared db 0.
const REDIS_URL = require('../helpers/test-redis').testRedisUrl();

// Per-run key so concurrent CI invocations don't collide.
const LOCK_KEY = `test:lvs:election-regression:${process.pid}:${Date.now()}`;

// node-redis v5 adapter to dcore's LeaseStore (3 methods).
function makeRedisLeaseStore(client) {
  return {
    async tryClaim(key, { owner, expiresAt }) {
      const ttlMs = Math.max(1, expiresAt - Date.now());
      const value = JSON.stringify({ owner, expiresAt });
      // SET NX PX — succeeds iff key absent. (Expiry handles the
      // "expired and reclaimable" case implicitly: when PX elapses,
      // the key is gone and the next NX succeeds.)
      const reply = await client.set(key, value, { NX: true, PX: ttlMs });
      return reply === 'OK';
    },
    async renewIfOwner(key, owner, newExpiresAt) {
      const ttlMs = Math.max(1, newExpiresAt - Date.now());
      const value = JSON.stringify({ owner, expiresAt: newExpiresAt });
      const script = `
        local cur = redis.call('GET', KEYS[1])
        if not cur then return 0 end
        local ok, d = pcall(cjson.decode, cur)
        if not ok or d.owner ~= ARGV[1] then return 0 end
        redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
        return 1
      `;
      const result = await client.eval(script, {
        keys: [key],
        arguments: [owner, value, String(ttlMs)],
      });
      if (Number(result) !== 1) throw new Error('lease lost');
    },
    async releaseIfOwner(key, owner) {
      const script = `
        local cur = redis.call('GET', KEYS[1])
        if not cur then return 0 end
        local ok, d = pcall(cjson.decode, cur)
        if ok and d.owner == ARGV[1] then redis.call('DEL', KEYS[1]); return 1 end
        return 0
      `;
      await client.eval(script, { keys: [key], arguments: [owner] }).catch(() => {});
    },
  };
}

async function tryConnect() {
  const client = createClient({
    url: REDIS_URL,
    // Same as src/services/redis-mesh-state.js: bail fast instead of
    // hanging on retry when no local Redis is up.
    socket: { connectTimeout: 3000, reconnectStrategy: false },
  });
  client.on('error', () => {}); // swallow — we surface the connect() reject.
  try {
    await client.connect();
  } catch {
    return null;
  }
  return client;
}

async function main() {
  console.log('\n=== Redis-backed leader-election regression (hub#994) ===');

  const client = await tryConnect();
  if (!client) {
    console.log(`  [SKIP] Redis at ${REDIS_URL} unreachable — install + start a local Redis to exercise.`);
    process.exit(0);
  }

  const store = makeRedisLeaseStore(client);
  let failed = 0;

  // --- Test 1: exactly-one election across 3 concurrent claimants ---
  console.log('  3 concurrent LeasedKVLock.start() against one Redis key');
  const owners = ['sfu-0', 'sfu-1', 'sfu-2'];
  const locks = owners.map(
    (ownerId) =>
      new LeasedKVLock({
        store,
        lockKey: LOCK_KEY,
        ttlMs: 5000,
        // Disable heartbeat to keep the test deterministic — we tear down via stop().
        heartbeatIntervalMs: 60_000,
        ownerId,
      })
  );

  try {
    const results = await Promise.all(locks.map((l) => l.start()));
    const winners = results.filter((r) => r === true).length;
    assert.strictEqual(winners, 1, `expected exactly 1 winner, got ${winners} (results=${JSON.stringify(results)})`);
    const leaders = locks.filter((l) => l.isLeader()).length;
    assert.strictEqual(leaders, 1, `expected exactly 1 isLeader()==true, got ${leaders}`);
    console.log(`  [PASS] exactly-one election (winner ownerId=${owners[results.indexOf(true)]})`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] exactly-one election: ${err.message}`);
  }

  // --- Test 2: after winner releases, a runner-up can claim ---
  console.log('  release-then-reclaim across remaining 2 instances');
  try {
    const winnerIdx = locks.findIndex((l) => l.isLeader());
    if (winnerIdx >= 0) await locks[winnerIdx].stop();
    const losers = locks.filter((_, i) => i !== winnerIdx);
    // start() is idempotent on already-leader, but these instances aren't
    // leaders — they should now contend for the freshly-released key.
    const second = await Promise.all(losers.map((l) => l.start()));
    const secondWinners = second.filter((r) => r === true).length;
    assert.strictEqual(secondWinners, 1, `expected exactly 1 second-round winner, got ${secondWinners}`);
    console.log('  [PASS] release-then-reclaim');
  } catch (err) {
    failed++;
    console.error(`  [FAIL] release-then-reclaim: ${err.message}`);
  }

  // Teardown
  for (const l of locks) {
    try { await l.stop(); } catch { /* best effort */ }
  }
  try { await client.del(LOCK_KEY); } catch { /* best effort */ }
  try { await client.quit(); } catch { /* best effort */ }

  console.log(failed === 0 ? '\nAll leader-election regression tests passed.' : `\n${failed} test(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
