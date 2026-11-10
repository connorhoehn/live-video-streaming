/**
 * Unit tests for src/api/channels/chatBans.js — Chat ban system
 *
 * Validates:
 *   1. banUser() POST: permanent ban, timed ban, missing userId → 400, Redis unavailable → 503
 *   2. unbanUser() DELETE: successful unban, user not banned → 404, Redis unavailable → 503
 *   3. listBans() GET: returns active bans, cleans up expired, handles empty list
 *   4. isUserBanned() helper: checks permanent/timed bans, validates expiry, cleans up expired
 *   5. Redis pub/sub: chat-bus events published for ban/unban (cross-pod propagation)
 *   6. Error handling: Redis errors → 500 + error JSON
 */

const { describe, it, mock } = require('node:test');
const assert = require('assert');
const chatBans = require('../../../src/api/channels/chatBans');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeMockRedis() {
  const storage = {
    sets: {},
    hashes: {},
    sortedSets: {},
    published: []
  };

  return {
    storage,
    async sAdd(key, value) {
      if (!storage.sets[key]) storage.sets[key] = new Set();
      storage.sets[key].add(value);
      return 1;
    },
    async zAdd(key, item) {
      if (!storage.sortedSets[key]) storage.sortedSets[key] = [];
      storage.sortedSets[key].push(item);
      return 1;
    },
    async hSet(key, data) {
      // node-redis v5 encodes every argument as string | Buffer and throws
      // a TypeError on anything else (null, undefined, numbers in objects).
      for (const [field, value] of Object.entries(data)) {
        if (typeof value !== 'string' && !Buffer.isBuffer(value)) {
          throw new TypeError(`hSet ${key}.${field} must be of type "string | Buffer", got ${value === null ? 'null' : typeof value}`);
        }
      }
      storage.hashes[key] = { ...(storage.hashes[key] || {}), ...data };
      return 1;
    },
    async publish(channel, message) {
      storage.published.push({ channel, message });
      return 1;
    },
    async sRem(key, value) {
      if (!storage.sets[key]) return 0;
      const existed = storage.sets[key].has(value);
      storage.sets[key].delete(value);
      return existed ? 1 : 0;
    },
    async zRem(key, value) {
      if (!storage.sortedSets[key]) return 0;
      const idx = storage.sortedSets[key].findIndex(i => i.value === value);
      if (idx === -1) return 0;
      storage.sortedSets[key].splice(idx, 1);
      return 1;
    },
    async del(key) {
      delete storage.hashes[key];
      return 1;
    },
    async sMembers(key) {
      if (!storage.sets[key]) return [];
      return Array.from(storage.sets[key]);
    },
    async hGetAll(key) {
      return storage.hashes[key] || {};
    },
    async zRemRangeByScore(key, min, max) {
      if (!storage.sortedSets[key]) return 0;
      const before = storage.sortedSets[key].length;
      storage.sortedSets[key] = storage.sortedSets[key].filter(item => {
        if (max === 'inf' || max === '+inf') return false;
        return item.score > parseFloat(max);
      });
      return before - storage.sortedSets[key].length;
    },
    async sIsMember(key, value) {
      if (!storage.sets[key]) return false;
      return storage.sets[key].has(value);
    },
    async zScore(key, value) {
      if (!storage.sortedSets[key]) return null;
      const item = storage.sortedSets[key].find(i => i.value === value);
      return item ? item.score : null;
    },
    // MULTI: queue commands, run them in order on exec (node-redis shape).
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
    }
  };
}

function makeMockRequest(params = {}, body = {}) {
  return { params, body };
}

function makeMockResponse() {
  let statusCode = 200;
  let body = null;
  let ended = false;

  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      body = data;
      return this;
    },
    end() {
      ended = true;
      return this;
    },
    getStatus: () => statusCode,
    getBody: () => body,
    isEnded: () => ended
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('src/api/channels/chatBans.js', () => {
  describe('banUser()', () => {
    it('creates permanent ban when no durationSeconds specified', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.banUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test' },
        { userId: 'user123', reason: 'spam' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const responseBody = res.getBody();
      assert.strictEqual(responseBody.userId, 'user123');
      assert.strictEqual(responseBody.reason, 'spam');
      assert.strictEqual(responseBody.expiresAt, null);

      // Verify Redis storage
      assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:test', 'user123'), true);
      const storedBan = await redis.hGetAll('chatban:arn:channel:test:user123');
      assert.strictEqual(storedBan.userId, 'user123');
    });

    it('permanent ban persists in Redis and is returned by listBans', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis } };
      const res = makeMockResponse();
      await chatBans.banUser(deps)(
        makeMockRequest({ arn: 'arn:channel:test' }, { userId: 'perma' }),
        res
      );
      assert.strictEqual(res.getStatus(), 200, JSON.stringify(res.getBody()));
      assert.strictEqual(res.getBody().expiresAt, null);

      const listRes = makeMockResponse();
      await chatBans.listBans(deps)(makeMockRequest({ arn: 'arn:channel:test' }), listRes);
      assert.strictEqual(listRes.getStatus(), 200);
      const bans = listRes.getBody();
      assert.strictEqual(bans.length, 1);
      assert.strictEqual(bans[0].userId, 'perma');
      assert.strictEqual(bans[0].expiresAt, null, 'permanent ban lists with expiresAt: null');
    });

    it('closes the banned user\'s local chat sockets via chatHub', async () => {
      const redis = makeMockRedis();
      const kicked = [];
      const deps = {
        redisMesh: { client: redis },
        chatHub: { kickBannedUser(arn, userId) { kicked.push({ arn, userId }); return 1; } }
      };
      const res = makeMockResponse();
      await chatBans.banUser(deps)(
        makeMockRequest({ arn: 'arn%3Achannel%3Atest' }, { userId: 'spammer', reason: 'x' }),
        res
      );
      assert.strictEqual(res.getStatus(), 200);
      assert.deepStrictEqual(kicked, [{ arn: 'arn:channel:test', userId: 'spammer' }]);
    });

    it('creates timed ban with expiry when durationSeconds provided', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.banUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test' },
        { userId: 'user456', reason: 'timeout', durationSeconds: 300 }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const responseBody = res.getBody();
      assert.strictEqual(responseBody.userId, 'user456');
      assert.notStrictEqual(responseBody.expiresAt, null);

      // Verify timed ban in sorted set
      const score = await redis.zScore('chatbans:arn:channel:test:timed', 'user456');
      assert.notStrictEqual(score, null);
      assert.ok(score > Date.now());
    });

    it('publishes ban event to chat-bus when chatHub present', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis }, chatHub: {} };
      const handler = chatBans.banUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test' },
        { userId: 'user789', reason: 'violation', durationSeconds: 60 }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      assert.strictEqual(redis.storage.published.length, 1);
      const event = JSON.parse(redis.storage.published[0].message);
      assert.strictEqual(event.type, 'user.banned');
      assert.strictEqual(event.userId, 'user789');
      assert.strictEqual(event.reason, 'violation');
      assert.strictEqual(event.durationSeconds, 60);
    });

    it('returns 400 when userId missing', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.banUser(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test' }, {});
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 400);
      assert.deepStrictEqual(res.getBody(), { error: 'userId required' });
    });

    it('returns 503 when Redis unavailable', async () => {
      const deps = { redisMesh: null };
      const handler = chatBans.banUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test' },
        { userId: 'user123' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 503);
      assert.deepStrictEqual(res.getBody(), { error: 'Redis not available' });
    });

    it('returns 500 when Redis operation fails', async () => {
      const redis = {
        async sAdd() { throw new Error('Redis connection lost'); }
      };
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.banUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test' },
        { userId: 'user123' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 500);
      assert.strictEqual(res.getBody().error, 'Redis connection lost');
    });
  });

  describe('unbanUser()', () => {
    it('removes user from ban sets and returns 204', async () => {
      const redis = makeMockRedis();
      // Pre-populate banned user
      await redis.sAdd('chatbans:arn:channel:test', 'user123');
      await redis.hSet('chatban:arn:channel:test:user123', { userId: 'user123' });

      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.unbanUser(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test', userId: 'user123' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 204);
      assert.strictEqual(res.isEnded(), true);
      assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:test', 'user123'), false);
    });

    it('publishes unban event to chat-bus when chatHub present', async () => {
      const redis = makeMockRedis();
      await redis.sAdd('chatbans:arn:channel:test', 'user456');

      const deps = { redisMesh: { client: redis }, chatHub: {} };
      const handler = chatBans.unbanUser(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test', userId: 'user456' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 204);
      assert.strictEqual(redis.storage.published.length, 1);
      const event = JSON.parse(redis.storage.published[0].message);
      assert.strictEqual(event.type, 'user.unbanned');
      assert.strictEqual(event.userId, 'user456');
    });

    it('returns 404 when user not banned', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.unbanUser(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test', userId: 'nonexistent' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 404);
      assert.deepStrictEqual(res.getBody(), { error: 'User not banned' });
    });

    it('returns 503 when Redis unavailable', async () => {
      const deps = { redisMesh: null };
      const handler = chatBans.unbanUser(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test', userId: 'user123' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 503);
      assert.deepStrictEqual(res.getBody(), { error: 'Redis not available' });
    });

    it('returns 500 when Redis operation fails', async () => {
      const redis = {
        async sRem() { throw new Error('Redis timeout'); }
      };
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.unbanUser(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test', userId: 'user123' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 500);
      assert.strictEqual(res.getBody().error, 'Redis timeout');
    });
  });

  describe('listBans()', () => {
    it('returns list of active bans', async () => {
      const redis = makeMockRedis();
      await redis.sAdd('chatbans:arn:channel:test', 'user1');
      await redis.sAdd('chatbans:arn:channel:test', 'user2');
      await redis.hSet('chatban:arn:channel:test:user1', {
        userId: 'user1',
        reason: 'spam',
        bannedAt: '2026-05-01T00:00:00Z'
      });
      await redis.hSet('chatban:arn:channel:test:user2', {
        userId: 'user2',
        reason: 'abuse',
        bannedAt: '2026-05-02T00:00:00Z',
        expiresAt: '2030-01-01T00:00:00Z'
      });

      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.listBans(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const bans = res.getBody();
      assert.strictEqual(bans.length, 2);
      assert.ok(bans.some(b => b.userId === 'user1'));
      assert.ok(bans.some(b => b.userId === 'user2'));
    });

    it('removes expired bans during listing', async () => {
      const redis = makeMockRedis();
      await redis.sAdd('chatbans:arn:channel:test', 'expired-user');
      await redis.hSet('chatban:arn:channel:test:expired-user', {
        userId: 'expired-user',
        reason: 'temp',
        bannedAt: '2026-01-01T00:00:00Z',
        expiresAt: '2026-01-02T00:00:00Z' // Past date
      });

      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.listBans(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const bans = res.getBody();
      assert.strictEqual(bans.length, 0);
      // Verify expired ban was cleaned up
      assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:test', 'expired-user'), false);
    });

    it('returns empty array when no bans exist', async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.listBans(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      assert.deepStrictEqual(res.getBody(), []);
    });

    it('returns 503 when Redis unavailable', async () => {
      const deps = { redisMesh: null };
      const handler = chatBans.listBans(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 503);
      assert.deepStrictEqual(res.getBody(), { error: 'Redis not available' });
    });

    it('returns 500 when Redis operation fails', async () => {
      const redis = {
        async zRemRangeByScore() { throw new Error('Redis error'); }
      };
      const deps = { redisMesh: { client: redis } };
      const handler = chatBans.listBans(deps);
      const req = makeMockRequest({ arn: 'arn:channel:test' });
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 500);
      assert.strictEqual(res.getBody().error, 'Redis error');
    });
  });

  describe('isUserBanned()', () => {
    it('returns true for permanently banned user', async () => {
      const redis = makeMockRedis();
      await redis.sAdd('chatbans:arn:channel:test', 'user123');

      const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:test', 'user123');
      assert.strictEqual(isBanned, true);
    });

    it('returns false for non-banned user', async () => {
      const redis = makeMockRedis();

      const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:test', 'user123');
      assert.strictEqual(isBanned, false);
    });

    it('returns true for timed ban that has not expired', async () => {
      const redis = makeMockRedis();
      const futureTimestamp = Date.now() + 300000; // 5 minutes from now
      await redis.sAdd('chatbans:arn:channel:test', 'user456');
      await redis.zAdd('chatbans:arn:channel:test:timed', {
        score: futureTimestamp,
        value: 'user456'
      });

      const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:test', 'user456');
      assert.strictEqual(isBanned, true);
    });

    it('returns false and cleans up expired timed ban', async () => {
      const redis = makeMockRedis();
      const pastTimestamp = Date.now() - 300000; // 5 minutes ago
      await redis.sAdd('chatbans:arn:channel:test', 'user789');
      await redis.zAdd('chatbans:arn:channel:test:timed', {
        score: pastTimestamp,
        value: 'user789'
      });
      await redis.hSet('chatban:arn:channel:test:user789', { userId: 'user789' });

      const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:test', 'user789');
      assert.strictEqual(isBanned, false);

      // Verify cleanup happened
      assert.strictEqual(await redis.sIsMember('chatbans:arn:channel:test', 'user789'), false);
      const score = await redis.zScore('chatbans:arn:channel:test:timed', 'user789');
      assert.strictEqual(score, null);
    });

    it('returns false on Redis error', async () => {
      const redis = {
        async sIsMember() { throw new Error('Redis connection lost'); }
      };

      const isBanned = await chatBans.isUserBanned(redis, 'arn:channel:test', 'user123');
      assert.strictEqual(isBanned, false);
    });
  });
});

// ── Moderation log ───────────────────────────────────────────────────────────
// Ban and unban land in the channel's moderation log with the caller as the
// actor; the log is a record, never a precondition, so a failing log write
// (rejected promise or synchronous throw) never fails the ban.

describe('chatBans moderation log', () => {
  const ARN = 'arn:channel:modlog';

  function hubRecording() {
    const entries = [];
    return {
      entries,
      kickBannedUser() {},
      async recordModerationAction(arn, entry) { entries.push({ arn, ...entry }); return entry; },
    };
  }

  it('a timed ban is logged as BAN_USER with actor, target, reason and duration', async () => {
    const hub = hubRecording();
    const deps = { redisMesh: { client: makeMockRedis() }, chatHub: hub };
    const req = makeMockRequest({ arn: ARN }, { userId: 'carol', reason: 'spam', durationSeconds: 600 });
    req.authMode = 'streamKey';
    const res = makeMockResponse();
    await chatBans.banUser(deps)(req, res);
    assert.strictEqual(res.getStatus(), 200);
    assert.deepStrictEqual(hub.entries, [{
      arn: ARN,
      action: 'BAN_USER',
      actor: { userId: 'server', credential: 'streamKey' },
      target: { userId: 'carol' },
      reason: 'spam',
      details: { durationSeconds: 600 },
    }]);
  });

  it('a permanent ban by a publisher JWT records the participant and a null duration', async () => {
    const hub = hubRecording();
    const deps = { redisMesh: { client: makeMockRedis() }, chatHub: hub };
    const req = makeMockRequest({ arn: ARN }, { userId: 'dave' });
    req.authMode = 'jwt';
    req.token = { sub: 'host-1' };
    const res = makeMockResponse();
    await chatBans.banUser(deps)(req, res);
    assert.strictEqual(res.getStatus(), 200);
    assert.deepStrictEqual(hub.entries[0].actor, { userId: 'host-1', credential: 'participantToken' });
    assert.deepStrictEqual(hub.entries[0].details, { durationSeconds: null });
    assert.strictEqual(hub.entries[0].reason, '');
  });

  it('an unban is logged as UNBAN_USER', async () => {
    const hub = hubRecording();
    const redis = makeMockRedis();
    await redis.sAdd(`chatbans:${ARN}`, 'erin');
    const deps = { redisMesh: { client: redis }, chatHub: hub };
    const req = makeMockRequest({ arn: ARN, userId: 'erin' });
    req.authMode = 'admin';
    const res = makeMockResponse();
    await chatBans.unbanUser(deps)(req, res);
    assert.strictEqual(res.getStatus(), 204);
    assert.deepStrictEqual(hub.entries, [{
      arn: ARN, action: 'UNBAN_USER', actor: { userId: 'server', credential: 'admin' }, target: { userId: 'erin' },
    }]);
  });

  it('an unban of a user who is not banned logs nothing', async () => {
    const hub = hubRecording();
    const deps = { redisMesh: { client: makeMockRedis() }, chatHub: hub };
    const res = makeMockResponse();
    await chatBans.unbanUser(deps)(makeMockRequest({ arn: ARN, userId: 'nobody' }), res);
    assert.strictEqual(res.getStatus(), 404);
    assert.strictEqual(hub.entries.length, 0);
  });

  for (const [label, recordModerationAction] of [
    ['rejects', async () => { throw new Error('log store down'); }],
    ['throws synchronously', () => { throw new Error('log store down'); }],
  ]) {
    it(`a log write that ${label} does not fail the ban or the unban`, async () => {
      const redis = makeMockRedis();
      const deps = { redisMesh: { client: redis }, chatHub: { kickBannedUser() {}, recordModerationAction } };
      const ban = makeMockResponse();
      await chatBans.banUser(deps)(makeMockRequest({ arn: ARN }, { userId: 'frank' }), ban);
      assert.strictEqual(ban.getStatus(), 200);
      assert.strictEqual(await redis.sIsMember(`chatbans:${ARN}`, 'frank'), true);
      const unban = makeMockResponse();
      await chatBans.unbanUser(deps)(makeMockRequest({ arn: ARN, userId: 'frank' }), unban);
      assert.strictEqual(unban.getStatus(), 204);
    });
  }

  it('the real ChatHub.recordModerationAction never rejects, even with its store failing', async () => {
    const ChatHub = require('../../../src/chat/ChatHub');
    const hub = new ChatHub({});
    hub.moderationLog.record = async () => { throw new Error('boom'); };
    assert.strictEqual(await hub.recordModerationAction(ARN, { action: 'BAN_USER' }), null);
    hub.closeAll();
  });
});
