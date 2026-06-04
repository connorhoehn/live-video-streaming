/**
 * Tests for the v3.1 RateLimitProfile system.
 *
 * Covers:
 *   - Profile resolution (channel → env → default)
 *   - Key strategies (ip / arn+mid / cold-or-warm / transportId)
 *   - createRouteLimiter mount + invocation (cold + warm gates)
 *   - Legacy backwards-compat (in-memory limiter still works)
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { strategies, getStrategy } = require('../src/middleware/rateLimitProfiles/keyStrategies');
const { profiles, resolveProfile, production, hangoutDev, legacyIp } = require('../src/middleware/rateLimitProfiles/profiles');
const { createRouteLimiter, _InMemoryRateLimiter } = require('../src/middleware/rateLimit');

function mockReq({ ip = '1.2.3.4', arn, mid, params = {}, body = {} } = {}) {
  const req = {
    ip,
    socket: { remoteAddress: ip },
    params: { ...params, ...(arn ? { arn: encodeURIComponent(arn) } : {}) },
    body,
    headers: {},
  };
  if (mid) {
    const token = jwt.sign({ mid, arn: arn || 'arn:t:c:1' }, 'test-secret');
    req.headers.authorization = `Bearer ${token}`;
  }
  return req;
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(n) { this.statusCode = n; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; },
  };
  return res;
}

describe('keyStrategies', () => {
  it('ip strategy keys by client IP', () => {
    const fn = getStrategy('ip');
    assert.strictEqual(fn(mockReq({ ip: '10.0.0.1' })), 'ip:10.0.0.1');
    // IPv6 mapped IPv4 prefix is stripped
    assert.strictEqual(fn(mockReq({ ip: '::ffff:10.0.0.1' })), 'ip:10.0.0.1');
  });

  it('arn+mid uses warm key when JWT mid present', () => {
    const fn = getStrategy('arn+mid');
    const key = fn(mockReq({ ip: '1.1.1.1', arn: 'arn:t:c:99', mid: 'm-abc' }));
    assert.strictEqual(key, 'warm:arn:t:c:99:m-abc');
  });

  it('arn+mid falls back to cold when no JWT', () => {
    const fn = getStrategy('arn+mid');
    const key = fn(mockReq({ ip: '1.1.1.1', arn: 'arn:t:c:99' }));
    assert.strictEqual(key, 'cold:arn:t:c:99:1.1.1.1');
  });

  it('cold-or-warm returns null for authenticated requests (skip gate)', () => {
    const fn = getStrategy('cold-or-warm');
    assert.strictEqual(fn(mockReq({ mid: 'm-x', arn: 'arn:t:c:1' })), null);
  });

  it('cold-or-warm returns IP-keyed bucket for unauthenticated requests', () => {
    const fn = getStrategy('cold-or-warm');
    assert.strictEqual(fn(mockReq({ ip: '5.5.5.5' })), 'cold-whip:5.5.5.5');
  });

  it('cold-or-warm treats admin token as cold (no mid)', () => {
    const fn = getStrategy('cold-or-warm');
    const req = mockReq({ ip: '5.5.5.5' });
    req.headers.authorization = 'Bearer admin';
    assert.strictEqual(fn(req), 'cold-whip:5.5.5.5');
  });

  it('transportId keys by route param', () => {
    const fn = getStrategy('transportId');
    assert.strictEqual(fn(mockReq({ params: { transportId: 't-xyz' } })), 'tid:t-xyz');
  });

  it('transportId falls back to ip when not in params', () => {
    const fn = getStrategy('transportId');
    assert.strictEqual(fn(mockReq({ ip: '7.7.7.7' })), 'ip:7.7.7.7');
  });

  it('arn+mid ignores forged signatures (used for keying only)', () => {
    // Forged JWT — keyer just decodes claims, doesn't verify. Bearer
    // auth downstream still rejects. Key bucket is still mid-based
    // so a forged-but-unique bucket is fine.
    const forged = jwt.sign({ mid: 'm-forged', arn: 'arn:t:c:1' }, 'wrong-secret');
    const req = mockReq({ ip: '1.1.1.1', arn: 'arn:t:c:1' });
    req.headers.authorization = `Bearer ${forged}`;
    const fn = getStrategy('arn+mid');
    assert.strictEqual(fn(req), 'warm:arn:t:c:1:m-forged');
  });
});

describe('resolveProfile', () => {
  it('returns production by default', () => {
    assert.strictEqual(resolveProfile().name, 'production');
  });

  it('picks the env-named profile when set', () => {
    assert.strictEqual(resolveProfile({ envName: 'hangout-dev' }).name, 'hangout-dev');
  });

  it('falls back to production when env name is unknown', () => {
    assert.strictEqual(resolveProfile({ envName: 'no-such-profile' }).name, 'production');
  });

  it('honors channel.rateLimitProfile override over env', () => {
    const channel = { rateLimitProfile: 'hangout-dev' };
    assert.strictEqual(resolveProfile({ channel, envName: 'production' }).name, 'hangout-dev');
  });
});

describe('profile shapes', () => {
  it('production gates whip.warm at 30/min keyed on arn+mid', () => {
    assert.strictEqual(production.routes['whip.warm'].max, 30);
    assert.strictEqual(production.routes['whip.warm'].key, 'arn+mid');
    assert.strictEqual(production.routes['whip.warm'].windowMs, 60_000);
  });

  it('production gates whip.cold at 10/min keyed on cold-or-warm', () => {
    assert.strictEqual(production.routes['whip.cold'].max, 10);
    assert.strictEqual(production.routes['whip.cold'].key, 'cold-or-warm');
  });

  it('production gates whep.create at 60/min keyed on arn+mid', () => {
    assert.strictEqual(production.routes['whep.create'].max, 60);
    assert.strictEqual(production.routes['whep.create'].key, 'arn+mid');
  });

  it('hangout-dev bumps maxes 10x without changing key strategies', () => {
    assert.strictEqual(hangoutDev.routes['whep.create'].max, 600);
    assert.strictEqual(hangoutDev.routes['whep.create'].key, production.routes['whep.create'].key);
  });

  it('legacy-ip mirrors pre-v3.1 IP-keyed behavior', () => {
    assert.strictEqual(legacyIp.routes['whip.cold'].max, 5);
    assert.strictEqual(legacyIp.routes['whip.cold'].key, 'ip');
    assert.strictEqual(legacyIp.routes['whep.create'].max, 30);
    assert.strictEqual(legacyIp.routes['whep.create'].key, 'ip');
  });
});

describe('createRouteLimiter', () => {
  function nextCalled() {
    const cb = { count: 0 };
    cb.fn = () => { cb.count += 1; };
    return cb;
  }

  it('production whip.warm allows authenticated requests up to 30/min', async () => {
    const deps = {};
    const mw = createRouteLimiter(deps, 'whip.warm');
    // Distinct (arn, mid) per request to avoid coupling to the shared
    // in-memory backend across tests.
    const arn = `arn:t:c:warm-${Date.now()}`;
    let passed = 0;
    let blocked = 0;
    for (let i = 0; i < 31; i++) {
      const req = mockReq({ ip: '1.1.1.1', arn, mid: 'm-warm' });
      // Express decodeURIComponent happens upstream; mirror it:
      req.params.arn = arn;
      const res = mockRes();
      const next = nextCalled();
      await mw(req, res, next.fn);
      if (res.statusCode === 429) blocked += 1; else passed += 1;
    }
    assert.strictEqual(passed, 30, 'first 30 pass');
    assert.strictEqual(blocked, 1, '31st is 429');
  });

  it('production whip.cold skips gate when authenticated (cold-or-warm returns null)', async () => {
    const deps = {};
    const mw = createRouteLimiter(deps, 'whip.cold');
    // Authenticated: cold-or-warm strategy returns null, gate skipped.
    const arn = `arn:t:c:cold-skip-${Date.now()}`;
    let passed = 0;
    for (let i = 0; i < 50; i++) {
      const req = mockReq({ ip: '2.2.2.2', arn, mid: 'm-skip' });
      req.params.arn = arn;
      const res = mockRes();
      const next = nextCalled();
      await mw(req, res, next.fn);
      if (res.statusCode !== 429) passed += 1;
    }
    assert.strictEqual(passed, 50, 'all 50 pass when authenticated (cold gate skipped)');
  });

  it('production whip.cold gates unauthenticated requests at 10/min per IP', async () => {
    const deps = {};
    const mw = createRouteLimiter(deps, 'whip.cold');
    let passed = 0;
    let blocked = 0;
    const distinctIp = `9.9.9.${Math.floor(Math.random() * 256)}`;
    for (let i = 0; i < 11; i++) {
      const req = mockReq({ ip: distinctIp });
      const res = mockRes();
      const next = nextCalled();
      await mw(req, res, next.fn);
      if (res.statusCode === 429) blocked += 1; else passed += 1;
    }
    assert.strictEqual(passed, 10, 'first 10 pass');
    assert.strictEqual(blocked, 1, '11th is 429');
  });

  it('hangout-dev profile lifts the gate 10x', async () => {
    const deps = {};
    const mw = createRouteLimiter(deps, 'whip.warm', { profile: hangoutDev });
    const arn = `arn:t:c:hd-${Date.now()}`;
    let passed = 0;
    for (let i = 0; i < 60; i++) {
      const req = mockReq({ ip: '3.3.3.3', arn, mid: 'm-hd' });
      req.params.arn = arn;
      const res = mockRes();
      const next = nextCalled();
      await mw(req, res, next.fn);
      if (res.statusCode !== 429) passed += 1;
    }
    assert.strictEqual(passed, 60, 'first 60 all pass under hangout-dev');
  });

  it('routes configured null in the profile become no-ops', async () => {
    const deps = {};
    const mw = createRouteLimiter(deps, 'whip.patch', { profile: legacyIp });
    const req = mockReq({ ip: '4.4.4.4' });
    const res = mockRes();
    const next = nextCalled();
    await mw(req, res, next.fn);
    assert.strictEqual(next.count, 1, 'no-op middleware calls next()');
    assert.strictEqual(res.statusCode, 200);
  });

  it('two-tab dev case: same IP, distinct mids → distinct buckets', async () => {
    const deps = {};
    const mw = createRouteLimiter(deps, 'whep.create');
    const arn = `arn:t:c:two-tab-${Date.now()}`;
    let passedA = 0; let passedB = 0;
    for (let i = 0; i < 60; i++) {
      const reqA = mockReq({ ip: '1.1.1.1', arn, mid: 'm-tabA' });
      const reqB = mockReq({ ip: '1.1.1.1', arn, mid: 'm-tabB' });
      reqA.params.arn = arn; reqB.params.arn = arn;
      const resA = mockRes(); const resB = mockRes();
      await mw(reqA, resA, () => {});
      await mw(reqB, resB, () => {});
      if (resA.statusCode !== 429) passedA += 1;
      if (resB.statusCode !== 429) passedB += 1;
    }
    assert.strictEqual(passedA, 60, 'tab A all pass — its own bucket');
    assert.strictEqual(passedB, 60, 'tab B all pass — separate bucket');
  });
});
