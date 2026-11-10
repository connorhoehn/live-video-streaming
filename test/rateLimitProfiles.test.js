/**
 * Rate-limit profiles (src/middleware/rateLimitProfiles/profiles.js) and the
 * route limiters built from them (createRouteLimiter):
 *
 *   - profile resolution (channel → env → production)
 *   - every route is defined by every profile; unknown names fail at build
 *   - each route limits at its configured max, keyed as configured, and
 *     answers 429 with Retry-After and the { error, retryAfter } body
 *   - addressMax applies to unauthenticated / failed-auth requests
 *   - whep.patch limits per transport with a per-address ceiling
 *   - hangout-dev scales limits; legacy-ip and internal-test turn gates off
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { sign } = require('../src/auth/participantTokens');
const { profiles, resolveProfile, production, hangoutDev, legacyIp, internalTest, ROUTES } = require('../src/middleware/rateLimitProfiles/profiles');
const { createRouteLimiter } = require('../src/middleware/rateLimit');

let seq = 0;
function uniqueAddr() {
  seq += 1;
  return `100.64.${(seq >> 8) & 255}.${seq & 255}`;
}

function mockReq({ addr, arn, token, params = {} } = {}) {
  const r = {
    socket: { remoteAddress: addr || uniqueAddr() },
    headers: {},
    params: { ...params, ...(arn ? { arn: encodeURIComponent(arn) } : {}) },
    query: {},
  };
  if (token) r.headers.authorization = `Bearer ${token}`;
  return r;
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

async function drive(mw, makeReq, n) {
  let passed = 0;
  let last = null;
  for (let i = 0; i < n; i++) {
    const res = mockRes();
    await mw(makeReq(i), res, () => { passed += 1; });
    last = res;
  }
  return { passed, last };
}

function assertRefused(res, cfg) {
  assert.strictEqual(res.statusCode, 429);
  const retryAfter = Number(res.headers['Retry-After']);
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= Math.ceil(cfg.windowMs / 1000),
    `Retry-After ${res.headers['Retry-After']} within the window`);
  assert.deepStrictEqual(res.body, { error: cfg.message, retryAfter });
  assert.strictEqual(res.headers['X-RateLimit-Remaining'], '0');
}

const limiter = (route, opts = {}) => createRouteLimiter({}, route, { trust: {}, redis: null, ...opts });

describe('resolveProfile', () => {
  it('returns production by default', () => {
    assert.strictEqual(resolveProfile().name, 'production');
  });

  it('picks the env-named profile when set', () => {
    assert.strictEqual(resolveProfile({ envName: 'hangout-dev' }).name, 'hangout-dev');
  });

  it('falls back to production when the env name is unknown', () => {
    assert.strictEqual(resolveProfile({ envName: 'no-such-profile' }).name, 'production');
  });

  it('honours channel.rateLimitProfile over env', () => {
    assert.strictEqual(resolveProfile({ channel: { rateLimitProfile: 'hangout-dev' }, envName: 'production' }).name, 'hangout-dev');
  });
});

describe('profile shapes', () => {
  it('every profile defines every route (null = gate off)', () => {
    for (const p of Object.values(profiles)) {
      assert.deepStrictEqual(Object.keys(p.routes).sort(), [...ROUTES].sort(), p.name);
    }
  });

  it('every profile exempts server credentials', () => {
    for (const p of Object.values(profiles)) assert.strictEqual(p.exempt.serverCredentials, true, p.name);
  });

  it('production keeps the WHIP/WHEP limits and keys them on verified identity', () => {
    assert.deepStrictEqual(
      ['whip.cold', 'whip.warm', 'whep.create'].map((r) => [production.routes[r].max, production.routes[r].key]),
      [[10, 'cold-or-warm'], [30, 'arn+identity'], [60, 'arn+identity']],
    );
  });

  it('there is no WHIP PATCH gate (no WHIP PATCH route exists)', () => {
    assert.ok(!ROUTES.includes('whip.patch'));
    assert.throws(() => createRouteLimiter({}, 'whip.patch'), /unknown rate-limit route/);
  });

  it('hangout-dev scales every limit 10x and keeps key strategies', () => {
    for (const route of ROUTES) {
      const p = production.routes[route];
      const h = hangoutDev.routes[route];
      assert.strictEqual(h.max, p.max * 10, route);
      assert.strictEqual(h.key, p.key, route);
      if (p.addressMax) assert.strictEqual(h.addressMax, p.addressMax * 10, route);
    }
  });

  it('legacy-ip keeps the old address-keyed WHIP/WHEP gates and nothing else', () => {
    assert.strictEqual(legacyIp.routes['whip.cold'].key, 'ip');
    assert.strictEqual(legacyIp.routes['whep.create'].max, 30);
    for (const route of ROUTES.filter((r) => !['whip.cold', 'whip.warm', 'whep.create'].includes(r))) {
      assert.strictEqual(legacyIp.routes[route], null, route);
    }
  });

  it('internal-test turns every gate off', async () => {
    for (const route of ROUTES) {
      const mw = createRouteLimiter({}, route, { profile: internalTest, trust: {}, redis: null });
      const r = await drive(mw, () => mockReq({}), 3);
      assert.strictEqual(r.passed, 3, route);
    }
  });
});

const IDENTITY_ROUTES = ROUTES.filter((r) => production.routes[r].key === 'identity');

describe('identity-keyed route limits', () => {
  it('covers the control-plane routes', () => {
    assert.deepStrictEqual(IDENTITY_ROUTES.sort(), [
      'channel.create', 'channel.delete', 'chat.ban', 'chat.event', 'clip.create', 'key.rotate',
      'participant.control', 'participant.read',
      'recording.compose', 'session.lifecycle', 'tap.create', 'timed.metadata',
      'token.chat', 'token.participant', 'token.playback',
    ]);
  });

  for (const route of IDENTITY_ROUTES) {
    const cfg = production.routes[route];

    it(`${route}: a verified caller gets ${cfg.max}/${cfg.windowMs / 1000}s, then 429 + Retry-After`, async () => {
      const arn = `arn:t:c:${route}-${Date.now()}`;
      const tok = sign({ arn, role: 'publisher', userId: `u-${route}` });
      const mw = limiter(route);
      const r = await drive(mw, () => mockReq({ arn, token: tok }), cfg.max + 1);
      assert.strictEqual(r.passed, cfg.max);
      assertRefused(r.last, cfg);
    });

    it(`${route}: unauthenticated callers get addressMax ${cfg.addressMax} per address`, async () => {
      const addr = uniqueAddr();
      const mw = limiter(route);
      const r = await drive(mw, () => mockReq({ addr, arn: 'arn:t:c:anon' }), cfg.addressMax + 1);
      assert.strictEqual(r.passed, cfg.addressMax);
      assertRefused(r.last, cfg);
    });
  }
});

describe('WHIP / WHEP gates', () => {
  it('whip.cold limits unauthenticated publishes per address at 10/min', async () => {
    const addr = uniqueAddr();
    const r = await drive(limiter('whip.cold'), () => mockReq({ addr }), 11);
    assert.strictEqual(r.passed, 10);
    assertRefused(r.last, production.routes['whip.cold']);
  });

  it('whep.create limits anonymous viewers per (channel, address)', async () => {
    const addr = uniqueAddr();
    const mw = limiter('whep.create');
    const a = await drive(mw, () => mockReq({ addr, arn: 'arn:t:c:pub-a' }), 61);
    const b = await drive(mw, () => mockReq({ addr, arn: 'arn:t:c:pub-b' }), 1);
    assert.strictEqual(a.passed, 60);
    assertRefused(a.last, production.routes['whep.create']);
    assert.strictEqual(b.passed, 1, 'another channel has its own bucket');
  });

  it('whep.patch limits per transport (20 per 10s)', async () => {
    const addr = uniqueAddr();
    const mw = limiter('whep.patch');
    const t1 = await drive(mw, () => mockReq({ addr, params: { transportId: 't-one' } }), 21);
    const t2 = await drive(mw, () => mockReq({ addr, params: { transportId: 't-two' } }), 1);
    assert.strictEqual(t1.passed, 20);
    assertRefused(t1.last, production.routes['whep.patch']);
    assert.strictEqual(t2.passed, 1, 'a neighbouring transport is unaffected');
  });

  it('whep.patch caps made-up transport ids with the per-address ceiling', async () => {
    const addr = uniqueAddr();
    const small = {
      ...production,
      routes: { ...production.routes, 'whep.patch': { ...production.routes['whep.patch'], ceiling: { windowMs: 60_000, max: 5 } } },
    };
    const mw = createRouteLimiter({}, 'whep.patch', { profile: small, trust: {}, redis: null });
    const r = await drive(mw, (i) => mockReq({ addr, params: { transportId: `fake-${i}` } }), 6);
    assert.strictEqual(r.passed, 5);
    assert.strictEqual(r.last.statusCode, 429);
    assert.ok(Number(r.last.headers['Retry-After']) >= 1);
  });

  it('hangout-dev lifts the WHIP warm gate 10x', async () => {
    const arn = `arn:t:c:hd-${Date.now()}`;
    const tok = sign({ arn, role: 'publisher', userId: 'u-hd' });
    const mw = createRouteLimiter({}, 'whip.warm', { profile: hangoutDev, trust: {}, redis: null });
    const r = await drive(mw, () => mockReq({ arn, token: tok }), 60);
    assert.strictEqual(r.passed, 60);
  });

  it('routes configured null in the profile become pass-throughs', async () => {
    const mw = createRouteLimiter({}, 'token.participant', { profile: legacyIp, trust: {}, redis: null });
    const r = await drive(mw, () => mockReq({}), 50);
    assert.strictEqual(r.passed, 50);
  });

  it('allowed responses carry X-RateLimit-Limit / Remaining', async () => {
    const res = mockRes();
    await limiter('whip.cold')(mockReq({}), res, () => {});
    assert.strictEqual(res.headers['X-RateLimit-Limit'], '10');
    assert.strictEqual(res.headers['X-RateLimit-Remaining'], '9');
  });
});
