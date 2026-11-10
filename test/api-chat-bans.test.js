/**
 * Unit tests for chat ban management (chatBans.js) (hub#1019).
 *
 * Covers:
 *  - Permanent ban flow: banUser → isUserBanned → unbanUser
 *  - Timed ban expiry: auto-expiry after durationSeconds timeout
 *  - listBans lazy cleanup: expired bans removed during listing
 *  - Cross-pod pub/sub: user.banned / user.unbanned event propagation
 *  - Error cases: missing userId, Redis unavailable, unban non-existent user
 *
 * All tests use mocked Redis and Express req/res — no real Redis or HTTP server.
 */

'use strict';

const assert = require('assert');
const chatBans = require('../src/api/channels/chatBans');

function mockRedisClient() {
  const banSets = {}; // chatbans:${arn} -> Set
  const timedBans = {}; // chatbans:${arn}:timed -> Map<userId, score>
  const banMeta = {}; // chatban:${arn}:${userId} -> object
  const publishedEvents = [];

  return {
    sAdd: async (key, userId) => {
      if (!banSets[key]) banSets[key] = new Set();
      banSets[key].add(userId);
      return 1;
    },
    sRem: async (key, userId) => {
      if (!banSets[key]) return 0;
      const had = banSets[key].has(userId);
      banSets[key].delete(userId);
      return had ? 1 : 0;
    },
    sIsMember: async (key, userId) => {
      return banSets[key] ? banSets[key].has(userId) : false;
    },
    // node-redis MULTI: queue commands, run them in order on exec().
    multi() {
      const client = this;
      const queued = [];
      const m = new Proxy({}, {
        get(_, name) {
          if (name === 'exec') return async () => { const out = []; for (const [n, a] of queued) out.push(await client[n](...a)); return out; };
          return (...args) => { queued.push([name, args]); return m; };
        },
      });
      return m;
    },
    sMembers: async (key) => {
      return banSets[key] ? Array.from(banSets[key]) : [];
    },
    zAdd: async (key, { score, value }) => {
      if (!timedBans[key]) timedBans[key] = new Map();
      timedBans[key].set(value, score);
      return 1;
    },
    zRem: async (key, userId) => {
      if (!timedBans[key]) return 0;
      const had = timedBans[key].has(userId);
      timedBans[key].delete(userId);
      return had ? 1 : 0;
    },
    zScore: async (key, userId) => {
      if (!timedBans[key]) return null;
      return timedBans[key].has(userId) ? timedBans[key].get(userId) : null;
    },
    zRemRangeByScore: async (key, min, max) => {
      if (!timedBans[key]) return 0;
      let removed = 0;
      for (const [userId, score] of timedBans[key].entries()) {
        if (score <= Date.now()) {
          timedBans[key].delete(userId);
          removed++;
        }
      }
      return removed;
    },
    hSet: async (key, data) => {
      banMeta[key] = data;
      return 1;
    },
    hGetAll: async (key) => {
      return banMeta[key] || {};
    },
    del: async (key) => {
      delete banMeta[key];
      return 1;
    },
    publish: async (channel, message) => {
      publishedEvents.push({ channel, message: JSON.parse(message) });
      return 1;
    },
    _publishedEvents: publishedEvents, // for assertions
    _banSets: banSets,
    _timedBans: timedBans,
    _banMeta: banMeta,
  };
}

function mockRequest(params = {}, body = {}) {
  return { params, body };
}

function mockResponse() {
  const res = {
    statusCode: 200,
    _body: null,
    _ended: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this._body = body;
      return this;
    },
    end() {
      this._ended = true;
      return this;
    },
  };
  return res;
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

async function main() {
  console.log('\n=== Chat ban management (chatBans.js) unit tests (hub#1019) ===');
  let pass = 0, fail = 0;

  // ── banUser tests ────────────────────────────────────────────────────────

  if (await runTest('banUser: permanent ban adds to set and publishes event', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis }, chatHub: true };
    const req = mockRequest({ arn: 'arn:channel:123' }, { userId: 'user-1', reason: 'spam' });
    const res = mockResponse();

    await chatBans.banUser(deps)(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res._body.userId, 'user-1');
    assert.strictEqual(res._body.reason, 'spam');
    assert.strictEqual(res._body.expiresAt, null);
    assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:123', 'user-1'), true);
    assert.strictEqual(redis._publishedEvents.length, 1);
    assert.strictEqual(redis._publishedEvents[0].message.type, 'user.banned');
    assert.strictEqual(redis._publishedEvents[0].message.userId, 'user-1');
  })) pass++; else fail++;

  if (await runTest('banUser: timed ban adds to sorted set with expiry', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis }, chatHub: true };
    const req = mockRequest({ arn: 'arn:channel:456' }, {
      userId: 'user-2',
      reason: 'timeout',
      durationSeconds: 60
    });
    const res = mockResponse();

    const beforeTimestamp = Date.now();
    await chatBans.banUser(deps)(req, res);
    const afterTimestamp = Date.now();

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res._body.userId, 'user-2');
    assert.notStrictEqual(res._body.expiresAt, null);

    const score = await redis.zScore('chatbans:arn:channel:456:timed', 'user-2');
    assert.ok(score >= beforeTimestamp + 60000 && score <= afterTimestamp + 60000);
  })) pass++; else fail++;

  if (await runTest('banUser: returns 400 when userId missing', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis }, chatHub: true };
    const req = mockRequest({ arn: 'arn:channel:789' }, { reason: 'spam' });
    const res = mockResponse();

    await chatBans.banUser(deps)(req, res);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res._body.error, 'userId required');
  })) pass++; else fail++;

  if (await runTest('banUser: returns 503 when Redis unavailable', async () => {
    const deps = { redisMesh: null };
    const req = mockRequest({ arn: 'arn:channel:999' }, { userId: 'user-3' });
    const res = mockResponse();

    await chatBans.banUser(deps)(req, res);

    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res._body.error, 'Redis not available');
  })) pass++; else fail++;

  // ── unbanUser tests ──────────────────────────────────────────────────────

  if (await runTest('unbanUser: removes from set and publishes event', async () => {
    const redis = mockRedisClient();
    await redis.sAdd('chatbans:arn:channel:abc', 'user-5');
    await redis.hSet('chatban:arn:channel:abc:user-5', { userId: 'user-5', reason: 'spam' });

    const deps = { redisMesh: { client: redis }, chatHub: true };
    const req = mockRequest({ arn: 'arn:channel:abc', userId: 'user-5' });
    const res = mockResponse();

    await chatBans.unbanUser(deps)(req, res);

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res._ended, true);
    assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:abc', 'user-5'), false);
    assert.strictEqual(redis._publishedEvents.length, 1);
    assert.strictEqual(redis._publishedEvents[0].message.type, 'user.unbanned');
    assert.strictEqual(redis._publishedEvents[0].message.userId, 'user-5');
  })) pass++; else fail++;

  if (await runTest('unbanUser: returns 404 when user not banned', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis }, chatHub: true };
    const req = mockRequest({ arn: 'arn:channel:def', userId: 'user-6' });
    const res = mockResponse();

    await chatBans.unbanUser(deps)(req, res);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(res._body.error, 'User not banned');
  })) pass++; else fail++;

  if (await runTest('unbanUser: returns 503 when Redis unavailable', async () => {
    const deps = { redisMesh: null };
    const req = mockRequest({ arn: 'arn:channel:ghi', userId: 'user-7' });
    const res = mockResponse();

    await chatBans.unbanUser(deps)(req, res);

    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res._body.error, 'Redis not available');
  })) pass++; else fail++;

  // ── listBans tests ───────────────────────────────────────────────────────

  if (await runTest('listBans: returns active bans', async () => {
    const redis = mockRedisClient();
    await redis.sAdd('chatbans:arn:channel:jkl', 'user-8');
    await redis.sAdd('chatbans:arn:channel:jkl', 'user-9');
    await redis.hSet('chatban:arn:channel:jkl:user-8', { userId: 'user-8', reason: 'spam', bannedAt: '2026-05-05T10:00:00Z', expiresAt: null });
    await redis.hSet('chatban:arn:channel:jkl:user-9', { userId: 'user-9', reason: 'timeout', bannedAt: '2026-05-05T11:00:00Z', expiresAt: null });

    const deps = { redisMesh: { client: redis } };
    const req = mockRequest({ arn: 'arn:channel:jkl' });
    const res = mockResponse();

    await chatBans.listBans(deps)(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res._body.length, 2);
    assert.ok(res._body.some(b => b.userId === 'user-8'));
    assert.ok(res._body.some(b => b.userId === 'user-9'));
  })) pass++; else fail++;

  if (await runTest('listBans: lazy cleanup removes expired bans', async () => {
    const redis = mockRedisClient();
    const expiredTimestamp = new Date(Date.now() - 10000).toISOString(); // 10s ago
    await redis.sAdd('chatbans:arn:channel:mno', 'user-10');
    await redis.hSet('chatban:arn:channel:mno:user-10', {
      userId: 'user-10',
      reason: 'timeout',
      bannedAt: '2026-05-05T10:00:00Z',
      expiresAt: expiredTimestamp
    });

    const deps = { redisMesh: { client: redis } };
    const req = mockRequest({ arn: 'arn:channel:mno' });
    const res = mockResponse();

    await chatBans.listBans(deps)(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res._body.length, 0); // expired ban removed
    assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:mno', 'user-10'), false);
  })) pass++; else fail++;

  if (await runTest('listBans: returns empty array when no bans', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis } };
    const req = mockRequest({ arn: 'arn:channel:pqr' });
    const res = mockResponse();

    await chatBans.listBans(deps)(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res._body.length, 0);
  })) pass++; else fail++;

  if (await runTest('listBans: returns 503 when Redis unavailable', async () => {
    const deps = { redisMesh: null };
    const req = mockRequest({ arn: 'arn:channel:stu' });
    const res = mockResponse();

    await chatBans.listBans(deps)(req, res);

    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res._body.error, 'Redis not available');
  })) pass++; else fail++;

  // ── isUserBanned tests ───────────────────────────────────────────────────

  if (await runTest('isUserBanned: returns true for permanently banned user', async () => {
    const redis = mockRedisClient();
    await redis.sAdd('chatbans:arn:channel:vwx', 'user-11');

    const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:vwx', 'user-11');

    assert.strictEqual(isBanned, true);
  })) pass++; else fail++;

  if (await runTest('isUserBanned: returns false for non-banned user', async () => {
    const redis = mockRedisClient();

    const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:yz1', 'user-12');

    assert.strictEqual(isBanned, false);
  })) pass++; else fail++;

  if (await runTest('isUserBanned: returns false for expired timed ban', async () => {
    const redis = mockRedisClient();
    const expiredScore = Date.now() - 10000; // 10s ago
    await redis.sAdd('chatbans:arn:channel:234', 'user-13');
    await redis.zAdd('chatbans:arn:channel:234:timed', { score: expiredScore, value: 'user-13' });
    await redis.hSet('chatban:arn:channel:234:user-13', { userId: 'user-13' });

    const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:234', 'user-13');

    assert.strictEqual(isBanned, false);
    // Verify cleanup happened
    assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:234', 'user-13'), false);
    assert.strictEqual(await redis.zScore('chatbans:arn:channel:234:timed', 'user-13'), null);
  })) pass++; else fail++;

  if (await runTest('isUserBanned: returns true for active timed ban', async () => {
    const redis = mockRedisClient();
    const futureScore = Date.now() + 60000; // 60s from now
    await redis.sAdd('chatbans:arn:channel:567', 'user-14');
    await redis.zAdd('chatbans:arn:channel:567:timed', { score: futureScore, value: 'user-14' });

    const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:567', 'user-14');

    assert.strictEqual(isBanned, true);
  })) pass++; else fail++;

  // ── Integration scenarios ────────────────────────────────────────────────

  if (await runTest('integration: ban → check → unban → check flow', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis }, chatHub: true };

    // Ban user
    const banReq = mockRequest({ arn: 'arn:channel:890' }, { userId: 'user-15', reason: 'spam' });
    const banRes = mockResponse();
    await chatBans.banUser(deps)(banReq, banRes);
    assert.strictEqual(banRes.statusCode, 200);

    // Check banned
    const isBanned1 = await chatBans.isUserBanned(redis, 'arn:channel:890', 'user-15');
    assert.strictEqual(isBanned1, true);

    // Unban user
    const unbanReq = mockRequest({ arn: 'arn:channel:890', userId: 'user-15' });
    const unbanRes = mockResponse();
    await chatBans.unbanUser(deps)(unbanReq, unbanRes);
    assert.strictEqual(unbanRes.statusCode, 204);

    // Check not banned
    const isBanned2 = await chatBans.isUserBanned(redis, 'arn:channel:890', 'user-15');
    assert.strictEqual(isBanned2, false);

    // Verify pub/sub events
    assert.strictEqual(redis._publishedEvents.length, 2);
    assert.strictEqual(redis._publishedEvents[0].message.type, 'user.banned');
    assert.strictEqual(redis._publishedEvents[1].message.type, 'user.unbanned');
  })) pass++; else fail++;

  if (await runTest('integration: timed ban expires after duration', async () => {
    const redis = mockRedisClient();
    const deps = { redisMesh: { client: redis }, chatHub: true };

    // Ban user with 1ms duration (simulates immediate expiry)
    const banReq = mockRequest({ arn: 'arn:channel:abc123' }, {
      userId: 'user-16',
      reason: 'timeout',
      durationSeconds: 0.001 // 1ms
    });
    const banRes = mockResponse();
    await chatBans.banUser(deps)(banReq, banRes);
    assert.strictEqual(banRes.statusCode, 200);

    // Wait 10ms for expiry
    await new Promise(resolve => setTimeout(resolve, 10));

    // Check banned - should auto-cleanup expired ban
    const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:abc123', 'user-16');
    assert.strictEqual(isBanned, false);
  })) pass++; else fail++;

  // ── Summary ──────────────────────────────────────────────────────────────

  console.log(`\nTotal: ${pass + fail} tests, ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
