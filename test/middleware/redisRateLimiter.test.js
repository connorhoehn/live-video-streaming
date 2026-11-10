/**
 * Redis-backed HTTP rate limiting (src/middleware/rateLimit.js):
 *
 *   - RedisRateLimiter decides with one atomic WINDOW_LUA call
 *   - two limiter instances (two pods) sharing one Redis share one budget
 *   - a limiter built while Redis is disconnected uses Redis once it connects
 *   - Redis disconnected / erroring / slow → per-pod memory fallback, with a
 *     warning logged (at most once a minute)
 *
 * Redis is an in-memory fake. Its eval() recognises only WINDOW_LUA and runs
 * the module's reference implementation (decideWindow) against a sorted set
 * stored as { score, member } pairs. The Lua is the same algorithm line for
 * line; see decideWindow's comment.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  WINDOW_LUA,
  decideWindow,
  createRouteLimiter,
  RateLimitStore,
  _RedisRateLimiter,
  _InMemoryRateLimiter,
} = require('../../src/middleware/rateLimit');

function makeRedisMesh({ failWith = null, delayMs = 0 } = {}) {
  const zsets = new Map();
  const ttl = new Map();
  const mesh = {
    connected: true,
    evalCalls: 0,
    zsets,
    ttl,
    client: {
      async eval(script, { keys, arguments: args }) {
        if (failWith) throw failWith;
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (script !== WINDOW_LUA) throw new Error('unknown script');
        for (const a of [...keys, ...args]) {
          if (typeof a !== 'string') throw new TypeError('redis argument must be a string');
        }
        mesh.evalCalls += 1;
        const [key] = keys;
        const [now, windowMs, max] = args.slice(0, 3).map(Number);
        const member = args[3];
        const entries = zsets.get(key) || [];
        const d = decideWindow(entries.map((e) => e.score), { now, windowMs, max });
        const kept = entries.filter((e) => e.score > now - windowMs);
        if (d.allowed) {
          kept.push({ score: now, member });
          ttl.set(key, windowMs + 1000);
        }
        zsets.set(key, kept);
        return [d.allowed ? 1 : 0, d.current, d.resetMs];
      },
    },
  };
  return mesh;
}

function makeLog() {
  const warnings = [];
  return {
    warnings,
    warn(fields, msg) { warnings.push({ fields, msg }); },
    info() {},
    error() {},
    debug() {},
  };
}

function mockReq(addr) {
  return { socket: { remoteAddress: addr }, headers: {}, params: {}, query: {} };
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(n) { this.statusCode = n; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function hit(mw, addr) {
  const res = mockRes();
  let passed = false;
  await mw(mockReq(addr), res, () => { passed = true; });
  return { passed, res };
}

describe('RedisRateLimiter', () => {
  it('allows up to the limit, then refuses with the time until the oldest entry expires', async () => {
    const mesh = makeRedisMesh();
    const limiter = new _RedisRateLimiter(mesh.client);
    for (let i = 1; i <= 5; i++) {
      const r = await limiter.check('1.2.3.4', 60_000, 5, 'ratelimit:whip.cold');
      assert.deepStrictEqual(r, { allowed: true, current: i, limit: 5 });
    }
    const refused = await limiter.check('1.2.3.4', 60_000, 5, 'ratelimit:whip.cold');
    assert.strictEqual(refused.allowed, false);
    assert.strictEqual(refused.current, 5);
    assert.ok(refused.resetMs > 59_000 && refused.resetMs <= 60_000);
  });

  it('stores one sorted set per bucket with a TTL a second past the window', async () => {
    const mesh = makeRedisMesh();
    await new _RedisRateLimiter(mesh.client).check('5.6.7.8', 10_000, 3, 'ratelimit:whep.patch');
    assert.deepStrictEqual([...mesh.zsets.keys()], ['ratelimit:whep.patch:5.6.7.8']);
    assert.strictEqual(mesh.ttl.get('ratelimit:whep.patch:5.6.7.8'), 11_000);
  });

  it('the in-memory fallback makes the same decisions as the Redis path', async () => {
    const mesh = makeRedisMesh();
    const redis = new _RedisRateLimiter(mesh.client);
    const memory = new _InMemoryRateLimiter();
    try {
      for (let i = 0; i < 4; i++) {
        const a = await redis.check('k', 60_000, 3, 'p');
        const b = memory.check('k', 60_000, 3, 'p');
        assert.strictEqual(a.allowed, b.allowed, `request ${i + 1}`);
        assert.strictEqual(a.current, b.current, `request ${i + 1}`);
      }
    } finally {
      memory.destroy();
    }
  });

  it('the Lua script removes expired entries, counts, and adds atomically in one call', () => {
    for (const cmd of ['ZREMRANGEBYSCORE', 'ZCARD', 'ZADD', 'PEXPIRE']) {
      assert.ok(WINDOW_LUA.includes(cmd), cmd);
    }
  });
});

describe('shared budget across pods', () => {
  it('two limiter instances sharing one Redis share one budget', async () => {
    const mesh = makeRedisMesh();
    const podA = createRouteLimiter({ channelRedis: mesh }, 'whip.cold', { trust: {} });
    const podB = createRouteLimiter({ channelRedis: mesh }, 'whip.cold', { trust: {} });
    let passed = 0;
    for (let i = 0; i < 6; i++) {
      if ((await hit(podA, '203.0.113.70')).passed) passed += 1;
      if ((await hit(podB, '203.0.113.70')).passed) passed += 1;
    }
    assert.strictEqual(passed, 10, '10/min across both pods, not 10 per pod');
    assert.strictEqual(mesh.evalCalls, 12);
  });

  it('a limiter built while Redis was disconnected uses Redis once it connects', async () => {
    const mesh = makeRedisMesh();
    mesh.connected = false;
    const mw = createRouteLimiter({ channelRedis: mesh }, 'whip.cold', { trust: {}, log: makeLog() });
    await hit(mw, '203.0.113.71');
    assert.strictEqual(mesh.evalCalls, 0);
    mesh.connected = true;
    await hit(mw, '203.0.113.71');
    assert.strictEqual(mesh.evalCalls, 1);
  });
});

describe('Redis failure falls back to per-pod memory and logs', () => {
  it('eval errors: requests are still limited (in memory) and a warning is logged once', async () => {
    const mesh = makeRedisMesh({ failWith: new Error('READONLY simulated failover') });
    const log = makeLog();
    const mw = createRouteLimiter({ channelRedis: mesh }, 'whip.cold', { trust: {}, log });
    let passed = 0;
    let last;
    for (let i = 0; i < 11; i++) {
      const r = await hit(mw, '203.0.113.72');
      if (r.passed) passed += 1;
      last = r.res;
    }
    assert.strictEqual(passed, 10, 'still limited, not fail-open');
    assert.strictEqual(last.statusCode, 429);
    const fallbackWarnings = log.warnings.filter((w) => /per-pod limits in memory/.test(w.msg));
    assert.strictEqual(fallbackWarnings.length, 1, 'one warning per minute, not one per request');
    assert.strictEqual(fallbackWarnings[0].fields.reason, 'redis_error');
    assert.match(fallbackWarnings[0].fields.err, /READONLY/);
  });

  it('a disconnected mesh is not called (its commands would queue until reconnect)', async () => {
    const mesh = makeRedisMesh();
    mesh.connected = false;
    const log = makeLog();
    const mw = createRouteLimiter({ channelRedis: mesh }, 'whip.cold', { trust: {}, log });
    const r = await hit(mw, '203.0.113.73');
    assert.ok(r.passed);
    assert.strictEqual(mesh.evalCalls, 0);
    assert.strictEqual(log.warnings[0].fields.reason, 'redis_disconnected');
  });

  it('a Redis call slower than the timeout falls back instead of stalling the request', async () => {
    const mesh = makeRedisMesh({ delayMs: 200 });
    const log = makeLog();
    const store = new RateLimitStore({ getRedis: () => mesh, timeoutMs: 20, log });
    const started = Date.now();
    const r = await store.check('slow', 60_000, 5, 'ratelimit:test');
    assert.ok(Date.now() - started < 150, 'did not wait for the slow call');
    assert.strictEqual(r.backend, 'memory');
    assert.strictEqual(r.allowed, true);
    assert.match(log.warnings[0].fields.err, /exceeded 20ms/);
  });

  it('no Redis wired at all uses memory without warning', async () => {
    const log = makeLog();
    const store = new RateLimitStore({ getRedis: () => null, log });
    const r = await store.check('none', 60_000, 5, 'ratelimit:test');
    assert.strictEqual(r.backend, 'memory');
    assert.strictEqual(log.warnings.length, 0);
  });
});
