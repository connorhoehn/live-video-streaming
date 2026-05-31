/**
 * Unit tests for src/middleware/idempotency.js (hub#1242).
 *
 * Validates the cache state machine:
 *   1. First request claims (SET NX) and returns state="claimed"
 *   2. Replay with same body hash returns state="replay" + the stored record
 *   3. Replay with different body hash returns state="conflict"
 *   4. Retry while first in-flight returns state="pending"
 *   5. Missing key or unavailable redis returns state="skipped"
 *   6. completeIdempotency overwrites pending → completed, resets TTL
 *   7. releaseIdempotency removes the pending marker on error path
 *   8. TTL race: claim expires between SET-NX failure and GET — second
 *      attempt re-claims successfully
 */

const assert = require('assert');
const {
  tryClaimIdempotency,
  completeIdempotency,
  releaseIdempotency,
  hashBody,
  DEFAULT_TTL_MS,
} = require('../src/middleware/idempotency');

/**
 * In-memory redis client supporting only:
 *   set(key, value, { NX, PX })   → 'OK' | null
 *   get(key)                      → string | null
 *   del(key)                      → 0 | 1
 *
 * `PX` is respected via a numeric expiry stamp. `expire(now)` advances time.
 */
function mockRedis({ throwOnSet = false, throwOnGet = false } = {}) {
  const store = new Map(); // key -> { value, expiresAt }
  let now = Date.now();
  const advance = (ms) => {
    now += ms;
    for (const [k, v] of store) {
      if (v.expiresAt && v.expiresAt <= now) store.delete(k);
    }
  };
  const client = {
    async set(key, value, opts = {}) {
      if (throwOnSet) throw new Error('redis SET injected failure');
      const existing = store.get(key);
      const live = existing && (!existing.expiresAt || existing.expiresAt > now);
      if (opts.NX && live) return null;
      const expiresAt = opts.PX ? now + opts.PX : null;
      store.set(key, { value, expiresAt });
      return 'OK';
    },
    async get(key) {
      if (throwOnGet) throw new Error('redis GET injected failure');
      const e = store.get(key);
      if (!e) return null;
      if (e.expiresAt && e.expiresAt <= now) {
        store.delete(key);
        return null;
      }
      return e.value;
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    },
  };
  return { client, advance, store };
}

// ── Test cases ───────────────────────────────────────────────────────────────

async function testHashBodyDeterministic() {
  console.log('  hashBody returns the same digest for identical bodies');
  const a = hashBody('v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n');
  const b = hashBody(Buffer.from('v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n', 'utf8'));
  assert.strictEqual(a, b, 'string and buffer should hash identically');
  assert.strictEqual(a.length, 64, 'sha256 hex is 64 chars');
}

async function testFirstRequestClaims() {
  console.log('  First request claims the key (state="claimed")');
  const { client } = mockRedis();
  const r = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'key-1', bodyHash: 'h1',
  });
  assert.strictEqual(r.state, 'claimed');
}

async function testSkippedWithoutKey() {
  console.log('  Missing key → state="skipped" (no cache interaction)');
  const { client, store } = mockRedis();
  const r = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: null, bodyHash: 'h1',
  });
  assert.strictEqual(r.state, 'skipped');
  assert.strictEqual(store.size, 0, 'no cache entry should be created');
}

async function testSkippedWithoutRedis() {
  console.log('  No redis → state="skipped"');
  const r = await tryClaimIdempotency({
    redis: null, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  assert.strictEqual(r.state, 'skipped');
}

async function testRedisSetErrorSkips() {
  console.log('  Redis SET throws → state="skipped" (handler 5xx-safe)');
  const { client } = mockRedis({ throwOnSet: true });
  const r = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  assert.strictEqual(r.state, 'skipped');
}

async function testPendingSeesPending() {
  console.log('  Second request while first in-flight → state="pending"');
  const { client } = mockRedis();
  const first = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  assert.strictEqual(first.state, 'claimed');

  const second = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  assert.strictEqual(second.state, 'pending');
}

async function testReplayReturnsCachedRecord() {
  console.log('  After complete, replay returns state="replay" + record');
  const { client } = mockRedis();
  await tryClaimIdempotency({
    redis: client, scope: 'whep', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  await completeIdempotency({
    redis: client, scope: 'whep', arn: 'arn:test', key: 'k', bodyHash: 'h1',
    response: {
      status: 201,
      headers: { 'Content-Type': 'application/sdp', 'ETag': '"abc"' },
      body: 'v=0\r\n...answer...',
    },
  });

  const replay = await tryClaimIdempotency({
    redis: client, scope: 'whep', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  assert.strictEqual(replay.state, 'replay');
  assert.strictEqual(replay.record.status, 201);
  assert.strictEqual(replay.record.body, 'v=0\r\n...answer...');
  assert.strictEqual(replay.record.headers['ETag'], '"abc"');
  assert.strictEqual(replay.record.headers['Content-Type'], 'application/sdp');
}

async function testConflictOnBodyMismatch() {
  console.log('  Same key + different body hash → state="conflict"');
  const { client } = mockRedis();
  await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h-original',
  });
  await completeIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h-original',
    response: { status: 201, headers: {}, body: 'orig' },
  });

  const second = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h-different',
  });
  assert.strictEqual(second.state, 'conflict');
}

async function testConflictAlsoWhilePending() {
  console.log('  Body mismatch while first still pending → state="conflict"');
  const { client } = mockRedis();
  await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h-a',
  });
  const second = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h-b',
  });
  assert.strictEqual(second.state, 'conflict');
}

async function testReleaseClearsPending() {
  console.log('  releaseIdempotency clears pending marker — next claim succeeds');
  const { client } = mockRedis();
  await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  await releaseIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k',
  });
  const re = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
  });
  assert.strictEqual(re.state, 'claimed', 'release allows the next claim to proceed');
}

async function testTtlExpiryAllowsReclaim() {
  console.log('  TTL expires → fresh claim succeeds');
  const { client, advance } = mockRedis();
  await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h1',
    ttlMs: 1000,
  });
  advance(1500);
  const re = await tryClaimIdempotency({
    redis: client, scope: 'whip', arn: 'arn:test', key: 'k', bodyHash: 'h2',
    ttlMs: 1000,
  });
  assert.strictEqual(re.state, 'claimed');
}

async function testCompleteResetsTtl() {
  console.log('  completeIdempotency resets the TTL window');
  const { client, advance, store } = mockRedis();
  await tryClaimIdempotency({
    redis: client, scope: 'whep', arn: 'arn:test', key: 'k', bodyHash: 'h1',
    ttlMs: 1000,
  });
  advance(500);
  await completeIdempotency({
    redis: client, scope: 'whep', arn: 'arn:test', key: 'k', bodyHash: 'h1',
    response: { status: 201, headers: {}, body: 'ok' },
    ttlMs: 1000,
  });
  // After complete, TTL is now+1000. Advance 700 — still alive (replay).
  advance(700);
  const r = await tryClaimIdempotency({
    redis: client, scope: 'whep', arn: 'arn:test', key: 'k', bodyHash: 'h1',
    ttlMs: 1000,
  });
  assert.strictEqual(r.state, 'replay');
}

async function testDefaultTtlIsOneMinute() {
  console.log('  DEFAULT_TTL_MS is 60s (matches task acceptance)');
  assert.strictEqual(DEFAULT_TTL_MS, 60_000);
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running idempotency middleware tests...');
  await testHashBodyDeterministic();
  await testFirstRequestClaims();
  await testSkippedWithoutKey();
  await testSkippedWithoutRedis();
  await testRedisSetErrorSkips();
  await testPendingSeesPending();
  await testReplayReturnsCachedRecord();
  await testConflictOnBodyMismatch();
  await testConflictAlsoWhilePending();
  await testReleaseClearsPending();
  await testTtlExpiryAllowsReclaim();
  await testCompleteResetsTtl();
  await testDefaultTtlIsOneMinute();
  console.log('All idempotency middleware tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
